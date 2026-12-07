// The reply the chat shows when a run ends without one. Small models often end on a tool
// call, or run out of steps mid-edit, and leave no text; the run's edits are still on the
// map waiting on Accept, so the reply says what they are, read off the two documents, and
// what the user could ask for next. Nothing here calls the model: on the free tier another
// request would spend the per-minute budget the next message needs.

import { type DocNode, type EditorDoc, nameOf, OPERATOR_INDEX } from '@noodles.gl/planner'
import type { ToolCall } from './types'

export interface ReplyInput {
  // What the model wrote
  text: string
  // The user pressed Stop
  aborted: boolean
  // The run used every step with tools still pending
  hitStepLimit: boolean
  toolCalls: ToolCall[]
  // The document before the run and after it
  before: EditorDoc
  after: EditorDoc
}

export const STEP_LIMIT_NOTE =
  '_I ran out of steps before I finished, so this may be incomplete. Ask me to continue._'

const MAX_FOLLOW_UPS = 3

export function composeReply(input: ReplyInput): string {
  const { text, aborted, hitStepLimit, toolCalls, before, after } = input
  const changed = summarizeChanges(before, after)
  const saved = savedFiles(toolCalls)
  const done = list(
    [changed, saved.length > 0 && `saved ${list(saved.map(p => `\`${p}\``))}`].filter(
      (c): c is string => Boolean(c)
    )
  )

  if (text.trim()) {
    // The model's own words stand; only a run cut short gets a note it cannot write itself.
    // Its text is every step's, so an opening "I'll look at the graph" can be all there is.
    return hitStepLimit ? `${text}\n\n${STEP_LIMIT_NOTE}` : text
  }

  if (aborted) return done ? `Stopped. So far I ${done}.` : '(stopped)'

  const failure = lastFailedEdit(toolCalls)
  if (!done) {
    if (failure) {
      return `I tried to change the graph, but the edit failed, so the project is unchanged: ${failure}`
    }
    return hitStepLimit
      ? 'I ran out of steps before I could finish. Try again, or ask for a smaller change.'
      : 'I could not finish an answer. Try asking again, or rephrase the request.'
  }

  const parts = [`I ${done}.`]
  if (failure) {
    parts.push(
      changed
        ? `My last edit failed and was not applied: ${failure}`
        : `The graph edit failed, so the graph is unchanged: ${failure}`
    )
  }
  if (hitStepLimit) parts.push(STEP_LIMIT_NOTE)
  const ideas = changed ? followUps(before, after) : []
  if (ideas.length > 0) parts.push(`Next you could:\n${ideas.map(i => `- ${i}`).join('\n')}`)
  return parts.join('\n\n')
}

/** "added Hexagon Layer `pickups` and connected 2 wires", or null when nothing changed. */
export function summarizeChanges(before: EditorDoc, after: EditorDoc): string | null {
  const was = new Map(before.nodes.map(n => [n.id, n]))
  const is = new Set(after.nodes.map(n => n.id))
  const added = after.nodes.filter(n => !was.has(n.id))
  // Any edit apply_modifications makes to a node: parameters, name, position, bypass
  const updated = after.nodes.filter(n => {
    const old = was.get(n.id)
    return old && JSON.stringify(old) !== JSON.stringify(n)
  })
  const removed = before.nodes.filter(n => !is.has(n.id))
  const edgeKey = (e: EditorDoc['edges'][number]) =>
    `${e.source}.${e.sourcePort}->${e.target}.${e.targetPort}`
  const oldEdges = new Set(before.edges.map(edgeKey))
  const newEdges = new Set(after.edges.map(edgeKey))
  const connected = after.edges.filter(e => !oldEdges.has(edgeKey(e))).length
  const disconnected = before.edges.filter(e => !newEdges.has(edgeKey(e))).length
  const keyframes =
    JSON.stringify(before.timeline ?? null) !== JSON.stringify(after.timeline ?? null)

  const clauses = [
    added.length > 0 && `added ${list(added.map(describeNode))}`,
    updated.length > 0 && `updated ${list(updated.map(n => `\`${nameOf(n)}\``))}`,
    removed.length > 0 && `deleted ${list(removed.map(n => `\`${nameOf(n)}\``))}`,
    // Wires into a new node come with adding it; say so only when no node was added
    added.length === 0 && connected > 0 && `connected ${plural(connected, 'wire')}`,
    disconnected > 0 && `disconnected ${plural(disconnected, 'wire')}`,
    keyframes && 'changed keyframes',
  ].filter((c): c is string => Boolean(c))
  return clauses.length > 0 ? list(clauses) : null
}

/** Things to ask for next, read off the parameters the run's new or changed layers have. */
export function followUps(before: EditorDoc, after: EditorDoc): string[] {
  const was = new Map(before.nodes.map(n => [n.id, n]))
  const touched = after.nodes.filter(n => {
    const old = was.get(n.id)
    return !old || JSON.stringify(old.params) !== JSON.stringify(n.params)
  })
  const layers = touched.filter(n => OPERATOR_INDEX.get(n.op)?.category === 'layer')
  const ideas: string[] = []
  for (const node of layers) {
    const op = OPERATOR_INDEX.get(node.op)
    if (!op) continue
    const has = (name: string) => op.params.some(p => p.name === name)
    const name = `\`${nameOf(node)}\``
    const extruded = op.params.find(p => p.name === 'extruded')
    if (extruded && (node.params.extruded ?? extruded.default) !== true) {
      ideas.push(`Show ${name} in 3D`)
    }
    if (has('colorRange')) ideas.push(`Try a different color range on ${name}`)
    const size = op.params.find(p => SIZE_PARAMS.has(p.name))
    if (size) ideas.push(`Change the ${withoutUnit(size.label).toLowerCase()} of ${name}`)
    if (has('opacity')) ideas.push(`Fade ${name} in on the timeline`)
  }
  if (layers.length > 0 && ideas.length < MAX_FOLLOW_UPS) {
    ideas.push('Filter the data to a time of day or an area')
  }
  return [...new Set(ideas)].slice(0, MAX_FOLLOW_UPS)
}

// "Radius (m)" → "Radius": the unit reads oddly in a sentence
function withoutUnit(label: string): string {
  const open = label.indexOf(' (')
  return open === -1 ? label : label.slice(0, open)
}

const SIZE_PARAMS = new Set([
  'radius',
  'cellSize',
  'radiusScale',
  'radiusPixels',
  'widthScale',
  'sizeScale',
  'cellSizePixels',
])

// Files write_file saved: they change the project's data, not the document
function savedFiles(toolCalls: ToolCall[]): string[] {
  const paths = toolCalls
    .filter(c => c.name === 'write_file' && c.result.success)
    .map(c => (c.result.data as { path?: unknown } | undefined)?.path)
    .filter((p): p is string => typeof p === 'string')
  return [...new Set(paths)]
}

// The specific problems of the last apply_modifications that failed, when no later one
// succeeded. The tool's own lead-in is written for the model, so it is dropped.
function lastFailedEdit(toolCalls: ToolCall[]): string | null {
  const edits = toolCalls.filter(c => c.name === 'apply_modifications')
  const last = edits[edits.length - 1]
  if (!last || last.result.success) return null
  const lines = (last.result.error ?? 'unknown error').split('\n')
  const problems = lines.length > 1 ? lines.slice(1) : lines
  return problems.join('; ')
}

// "hexagon layer `pickups`", "attribute `pickup`": a layer by its label, which says what it
// draws, anything else by its operator, since labels such as "Attribute Create" read as verbs
function describeNode(node: DocNode): string {
  const op = OPERATOR_INDEX.get(node.op)
  const kind = op?.category === 'layer' ? op.label.toLowerCase() : node.op
  return `${kind} \`${nameOf(node)}\``
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

// "a", "a and b", "a, b and c"
function list(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}
