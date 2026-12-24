// The agent loop: stream a turn, execute whatever tools the model asked for,
// feed the results back, repeat until it stops asking.
//
// Everything provider-specific sits behind AgentProvider, and everything
// context-cost-specific behind ToolRouter and result-budget. What is left here
// is the control flow: step limits, parallel vs serial tool execution, and the
// screenshot handoff.

import { debugAiChat } from '../../utils/debug'
import type { MCPTools } from '../mcp-tools'
import { getToolDefinition } from '../tool-definitions'
import type { ProjectModification, ToolCall, ToolResult } from '../types'
import { capToolResult, resultBudgetChars } from './result-budget'
import { FIND_TOOLS_NAME, type ToolRouter } from './tool-router'
import type {
  AgentContent,
  AgentEvent,
  AgentMessage,
  AgentProvider,
  AgentUsage,
  StopReason,
} from './types'

// A step is one model turn plus its tool batch. Enough for a real
// inspect-then-act-then-verify sequence, few enough that a model stuck in a
// retry loop cannot spend the whole context window.
const DEFAULT_MAX_STEPS = 12
const SMALL_MODEL_MAX_STEPS = 6
const SMALL_CONTEXT_TOKENS = 32_000

const DEFAULT_MAX_TOKENS = 8192

// Small models loop: the same lookup after it failed, the same edit queued six
// times. An identical call gets the earlier outcome back as an error instead of
// running again, and the call that reaches this count ends the run.
const REPEAT_LIMIT = 3
const REPEAT_PREVIEW_CHARS = 200

interface ScreenshotData {
  screenshot: string
  format?: 'png' | 'jpeg'
}

interface ModificationsData {
  modifications: ProjectModification[]
}

function isScreenshotData(data: unknown): data is ScreenshotData {
  return (
    typeof data === 'object' &&
    data !== null &&
    'screenshot' in data &&
    typeof (data as ScreenshotData).screenshot === 'string'
  )
}

// delegate is marked mutating because its child may edit the graph, but a report
// is a claim, not a change. Only changed: true, set when one of the child's own
// tools changed the project, tells the parent work landed.
function reportsWithoutEdits(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    'report' in data &&
    (data as { changed?: unknown }).changed !== true
  )
}

// Whether a successful mutating call changed the project. run_code is marked
// mutating because it can set field values, but most calls only read, and it
// reports changedFieldValues when one did change.
function changedProject(outcome: { name: string; result: ToolResult }): boolean {
  if (outcome.name === 'run_code') {
    const data = outcome.result.data as { changedFieldValues?: unknown } | undefined
    return data?.changedFieldValues === true
  }
  return !reportsWithoutEdits(outcome.result.data)
}

function isModificationsData(data: unknown): data is ModificationsData {
  return (
    typeof data === 'object' &&
    data !== null &&
    'modifications' in data &&
    Array.isArray((data as ModificationsData).modifications)
  )
}

export function maxStepsFor(provider: AgentProvider): number {
  return provider.contextWindow < SMALL_CONTEXT_TOKENS ? SMALL_MODEL_MAX_STEPS : DEFAULT_MAX_STEPS
}

export interface RunAgentParams {
  provider: AgentProvider
  tools: MCPTools
  router: ToolRouter
  systemPrompt: string
  // Full transcript including the user turn that starts this run
  messages: AgentMessage[]
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
  maxSteps?: number
  maxTokens?: number
  // Sub-agents run at depth 1 and may not spawn their own
  depth?: number
}

export interface AgentRunResult {
  text: string
  toolCalls: ToolCall[]
  modifications: ProjectModification[]
  // Transcript with every assistant turn and tool result appended
  messages: AgentMessage[]
  usage: AgentUsage
  stopReason: StopReason
  steps: number
  // The run used every step it had while the model still wanted tools, so its work may be
  // unfinished
  hitStepLimit: boolean
}

export async function runAgent(params: RunAgentParams): Promise<AgentRunResult> {
  const {
    provider,
    tools,
    router,
    systemPrompt,
    signal,
    onEvent,
    maxTokens = DEFAULT_MAX_TOKENS,
    depth = 0,
  } = params

  const maxSteps = params.maxSteps ?? maxStepsFor(provider)
  const resultBudget = resultBudgetChars(provider.contextWindow)

  const messages: AgentMessage[] = [...params.messages]
  const toolCalls: ToolCall[] = []
  const modifications: ProjectModification[] = []
  const usage: AgentUsage = { inputTokens: 0, outputTokens: 0 }

  let text = ''
  let stopReason: StopReason = 'end_turn'
  let steps = 0

  const seen = new Map<string, SeenCall>()
  let looping = false
  // Whether any mutating tool actually succeeded. Keyframe tools change the
  // project without going through the modifications list, so the list alone is
  // not enough to tell whether the run did anything.
  let mutated = false

  while (steps < maxSteps) {
    if (signal?.aborted)
      return {
        text,
        toolCalls,
        modifications,
        messages,
        usage,
        stopReason: 'aborted',
        steps,
        hitStepLimit: false,
      }

    steps++

    const turn = await streamTurnUnlocking(router, {
      provider,
      request: {
        system: systemPrompt,
        messages,
        tools: router.getTools(),
        maxTokens,
      },
      signal,
      onEvent,
    })

    text += turn.text
    accumulateUsage(usage, turn.usage)
    stopReason = turn.stopReason

    if (turn.stopReason === 'aborted') break

    // Record the assistant turn verbatim, tool_use blocks included: the next
    // request has to carry them or the tool results have nothing to attach to.
    // Provider blocks lead, because Anthropic requires thinking before text.
    const assistantContent: AgentContent[] = [...turn.providerBlocks]
    if (turn.text) assistantContent.push({ type: 'text', text: turn.text })
    for (const call of turn.toolCalls) {
      assistantContent.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input })
    }
    if (assistantContent.length > 0) messages.push({ role: 'assistant', content: assistantContent })

    if (turn.toolCalls.length === 0) break

    // A call is judged against the history as it stands when its turn comes, not
    // as it stood when the batch arrived: a write earlier in the batch clears it
    // (seek 5 then 0 both run), and a call the batch already made counts as made
    // (an identical second edit is refused)
    const refuse = (call: StreamedTurn['toolCalls'][number]): ToolOutcome | null => {
      const prior = seen.get(callSignature(call))
      if (!prior) return null
      prior.count++
      if (prior.count >= REPEAT_LIMIT) looping = true
      onEvent?.({
        type: 'diagnostic',
        kind: 'repeated_tool_call',
        detail: `${call.name} ×${prior.count}`,
      })
      const result: ToolResult = {
        success: false,
        error: `You already called ${call.name} with these arguments and got ${prior.outcome}. Calling it again returns the same thing — try a different tool or different arguments, or answer with what you know.`,
      }
      return { ...call, result, capped: result }
    }

    const record = (outcome: ToolOutcome) => {
      const readOnly = isReadOnly(outcome.name, router)
      // A successful write can change what any earlier call returns or does, so
      // they may all run again: a read may see something new, and repeating an
      // earlier write (a playhead back to 0 after 5) undoes this one
      if (!readOnly && outcome.result.success) {
        if (changedProject(outcome)) mutated = true
        seen.clear()
      }
      seen.set(callSignature(outcome), {
        count: 1,
        outcome: describeOutcome(outcome.capped),
        readOnly,
      })
    }

    const callParams: ToolCallParams = { tools, router, depth, signal }
    const executed: ToolOutcome[] = []
    const allReadOnly = turn.toolCalls.every(call => isReadOnly(call.name, router))

    if (allReadOnly && turn.toolCalls.length > 1) {
      // Reads overlap. Nothing in the batch can change another's answer, so each
      // distinct call runs once and a duplicate gets the refusal afterwards.
      const distinct = new Map<string, StreamedTurn['toolCalls'][number]>()
      for (const call of turn.toolCalls) {
        const signature = callSignature(call)
        if (!seen.has(signature) && !distinct.has(signature)) distinct.set(signature, call)
      }
      const ran = await Promise.all(
        [...distinct.values()].map(call => runOne(call, callParams, resultBudget))
      )
      for (const outcome of ran) record(outcome)
      const ranById = new Map(ran.map(outcome => [outcome.id, outcome]))
      for (const call of turn.toolCalls) {
        executed.push(ranById.get(call.id) ?? (refuse(call) as ToolOutcome))
      }
    } else {
      // Once a write is in the batch, everything runs in order: two
      // apply_modifications racing on one graph would interleave unpredictably,
      // and a read beside a write could observe either side of it
      for (const call of turn.toolCalls) {
        const refused = refuse(call)
        if (refused) {
          executed.push(refused)
          continue
        }
        const outcome = await runOne(call, callParams, resultBudget)
        record(outcome)
        executed.push(outcome)
      }
    }

    const resultContent: AgentContent[] = []
    let pendingScreenshot: { data: string; mediaType: string } | null = null

    for (const outcome of executed) {
      toolCalls.push({ name: outcome.name, params: outcome.input, result: outcome.result })

      if (outcome.result.success && isModificationsData(outcome.result.data)) {
        modifications.push(...outcome.result.data.modifications)
      }

      // A base64 screenshot in a tool result would be re-sent on every
      // subsequent request. Hand it to the model as an image block on this one
      // message instead, where the transport can drop it from history later.
      if (
        provider.supportsImages &&
        outcome.result.success &&
        isScreenshotData(outcome.result.data)
      ) {
        pendingScreenshot = {
          data: outcome.result.data.screenshot,
          mediaType: `image/${outcome.result.data.format ?? 'jpeg'}`,
        }
      }

      resultContent.push({
        type: 'tool_result',
        toolUseId: outcome.id,
        content: JSON.stringify(outcome.capped),
        isError: !outcome.result.success,
      })
    }

    if (pendingScreenshot) {
      resultContent.push({
        type: 'image',
        mediaType: pendingScreenshot.mediaType,
        data: pendingScreenshot.data,
      })
    }

    messages.push({ role: 'user', content: resultContent })

    if (looping) {
      debugAiChat('[agent] stopping: the model repeated a tool call %d times', REPEAT_LIMIT)
      break
    }
  }

  const hitStepLimit = steps >= maxSteps && stopReason === 'tool_use'
  if (hitStepLimit) {
    debugAiChat('[agent] hit the %d step limit with tools still pending', maxSteps)
  }

  // A modifications array written into the reply as JSON is not picked up: only
  // apply_modifications validates a batch against the project, and the user
  // accepts what reaches them as a proposal. A reply claiming such a block was
  // applied is caught by the claim check below.

  // Small models announce edits they never made — "the radius is now 10", one
  // step, no tool call. Passing that on unmarked reads as done, so the reply
  // carries a correction and the run carries a diagnostic the bench can count.
  if (!mutated && modifications.length === 0 && claimsAnEdit(text)) {
    onEvent?.({ type: 'diagnostic', kind: 'unverified_edit_claim' })
    debugAiChat('[agent] reply claims an edit but no tool changed the project')
    text += `\n\n${UNVERIFIED_EDIT_NOTE}`
  }

  return { text, toolCalls, modifications, messages, usage, stopReason, steps, hitStepLimit }
}

export const UNVERIFIED_EDIT_NOTE =
  '_Nothing was applied: the project is unchanged. The step above describes what should happen, not what happened._'

// Past-tense claims of a change that landed. Deliberately narrow: it only ever
// runs when the project really is unchanged, so a stray match costs a redundant
// note, while "I cannot change it" matching costs nothing worth avoiding.
const EDIT_CLAIM =
  /\b(?:added|created|updated|changed|set|connected|wired|removed|deleted|fixed|renamed|applied|enabled|disabled)\b(?![^.!?]*\?)/gi
// Past or perfect aspect only. "is currently set to #8d12af" describes the graph
// and is the right answer to a question; "has been set to 10" claims a change.
const CLAIM_SUBJECT =
  /\b(?:i(?:'ve| have)?|we(?:'ve| have)?|has|have|had|was|were|been|now|successfully)\s+\w*\s*$/i

export function claimsAnEdit(text: string): boolean {
  // Every verb, not the first: "is currently set to purple. I have changed it"
  // describes, then claims. "I set the radius" is a claim; "set the radius
  // yourself" is an instruction.
  for (const match of text.matchAll(EDIT_CLAIM)) {
    if (CLAIM_SUBJECT.test(text.slice(0, match.index))) return true
  }
  return false
}

interface SeenCall {
  count: number
  outcome: string
  readOnly: boolean
}

// Key order is not part of the arguments: {"a":1,"b":2} and {"b":2,"a":1} are
// the same call. Array order is.
function callSignature(call: { name: string; input: Record<string, unknown> }): string {
  return `${call.name}:${JSON.stringify(sortKeys(call.input))}`
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, sortKeys((value as Record<string, unknown>)[key])])
  )
}

function describeOutcome(result: ToolResult): string {
  const text = result.success
    ? `success: ${JSON.stringify(result.data ?? null)}`
    : `error: ${result.error ?? 'failed'}`
  return text.length > REPEAT_PREVIEW_CHARS ? `${text.slice(0, REPEAT_PREVIEW_CHARS)}…` : text
}

interface StreamedTurn {
  text: string
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>
  providerBlocks: Array<Extract<AgentContent, { type: 'provider_block' }>>
  usage: AgentUsage | null
  stopReason: StopReason
}

interface StreamTurnParams {
  provider: AgentProvider
  request: Parameters<AgentProvider['stream']>[0]
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
}

// Groq's words when a reply calls a tool the request did not send
const UNSENT_TOOL = /attempted to call tool '([^']+)' which was not in request\.tools/

// The loop runs a call to a real tool it never sent (executeTool), but some
// OpenAI-compatible servers, Groq among them, check the reply against the request
// and refuse the whole reply instead. Then the tool is unlocked and the step asked
// again, once, provided nothing had streamed yet, so the user never sees a reply
// twice. The system prompt names only tools that are always sent, so this is the
// fallback for a model that guesses a name on its own.
async function streamTurnUnlocking(
  router: ToolRouter,
  params: StreamTurnParams
): Promise<StreamedTurn> {
  let streamed = false
  const relay = (event: AgentEvent) => {
    streamed = true
    params.onEvent?.(event)
  }
  try {
    return await streamTurn({ ...params, onEvent: relay })
  } catch (error) {
    const name = error instanceof Error ? UNSENT_TOOL.exec(error.message)?.[1] : undefined
    if (streamed || !name || !router.unlockTool(name)) throw error
    params.onEvent?.({ type: 'diagnostic', kind: 'unsent_tool_retried', detail: name })
    return streamTurn({ ...params, request: { ...params.request, tools: router.getTools() } })
  }
}

async function streamTurn(params: StreamTurnParams): Promise<StreamedTurn> {
  const { provider, request, signal, onEvent } = params

  const turn: StreamedTurn = {
    text: '',
    toolCalls: [],
    providerBlocks: [],
    usage: null,
    stopReason: 'end_turn',
  }

  for await (const event of provider.stream(request, signal)) {
    onEvent?.(event)

    switch (event.type) {
      case 'text_delta':
        turn.text += event.text
        break
      case 'tool_call':
        turn.toolCalls.push({ id: event.id, name: event.name, input: event.input })
        break
      case 'provider_block':
        turn.providerBlocks.push({
          type: 'provider_block',
          provider: event.provider,
          block: event.block,
        })
        break
      case 'usage':
        turn.usage = event.usage
        break
      case 'stop':
        turn.stopReason = event.reason
        break
    }
  }

  return turn
}

// What a single tool call needs: the executors, plus the depth and signal that
// harness tools like delegate pass down to their own nested run
interface ToolCallParams {
  tools: MCPTools
  router: ToolRouter
  depth: number
  signal?: AbortSignal
}

interface ToolOutcome {
  id: string
  name: string
  input: Record<string, unknown>
  result: ToolResult
  capped: ToolResult
}

export function isReadOnly(toolName: string, router?: ToolRouter): boolean {
  // find_tools only mutates the router's own disclosure state, never the graph
  if (toolName === FIND_TOOLS_NAME) return true
  const harness = router?.getHarnessTool(toolName)
  if (harness) return harness.readOnly
  return getToolDefinition(toolName)?.annotations.readOnlyHint === true
}

async function runOne(
  call: { id: string; name: string; input: Record<string, unknown> },
  params: ToolCallParams,
  resultBudget: number
): Promise<ToolOutcome> {
  let result: ToolResult
  try {
    result = await executeTool(call.name, call.input, params)
  } catch (error) {
    result = {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error executing tool',
    }
  }

  // Screenshots travel as an image block, so the base64 never belongs in the
  // text result, capped or not
  const forModel: ToolResult =
    result.success && isScreenshotData(result.data)
      ? {
          success: true,
          data: {
            ...omitScreenshot(result.data),
            message: 'Screenshot captured and attached to this message for your analysis',
          },
        }
      : result

  const capped = capToolResult(call.name, forModel, resultBudget)
  if (capped.truncated) {
    debugAiChat(
      '[agent] truncated %s result to %d chars (budget %d)',
      call.name,
      capped.chars,
      resultBudget
    )
  }

  return { id: call.id, name: call.name, input: call.input, result, capped: capped.result }
}

function omitScreenshot(data: ScreenshotData): Record<string, unknown> {
  const { screenshot: _screenshot, ...rest } = data
  return rest as Record<string, unknown>
}

async function executeTool(
  name: string,
  input: Record<string, unknown>,
  params: ToolCallParams
): Promise<ToolResult> {
  const { tools, router, depth, signal } = params

  // A stopped run keeps reading until it settles, but it changes nothing more: the user may
  // have moved on to another conversation, which undoes what the run already did
  if (signal?.aborted && !isReadOnly(name, router)) {
    return { success: false, error: 'The user stopped this reply.' }
  }

  if (name === FIND_TOOLS_NAME) return router.findTools(input)

  // A narrowed router (a sub-agent's) has to refuse here as well as omit from the
  // tool list, because a model can name a tool it was never offered
  if (!router.isAllowed(name)) {
    return { success: false, error: `${name} is not available to this agent` }
  }

  const harness = router.getHarnessTool(name)
  if (harness) {
    if (!router.isCallable(name)) router.findTools({ query: name, limit: 1 })
    return harness.execute(input, { depth, signal })
  }

  const definition = getToolDefinition(name)
  if (!definition) return { success: false, error: `Unknown tool: ${name}` }

  // A model can name a tool it was never offered. Run it anyway — the definition
  // is real and the call is well-formed — but unlock it so the schema is present
  // next request instead of it guessing at the arguments again.
  if (!router.isCallable(name)) router.findTools({ query: name, limit: 1 })

  return definition.execute(tools, input)
}

function accumulateUsage(total: AgentUsage, turn: AgentUsage | null) {
  if (!turn) return
  total.inputTokens += turn.inputTokens
  total.outputTokens += turn.outputTokens
  if (turn.cachedInputTokens !== undefined) {
    total.cachedInputTokens = (total.cachedInputTokens ?? 0) + turn.cachedInputTokens
  }
  if (turn.costUsd !== undefined) {
    total.costUsd = (total.costUsd ?? 0) + turn.costUsd
  }
}
