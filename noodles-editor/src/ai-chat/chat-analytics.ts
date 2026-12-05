// Analytics for one turn of the AI assistant: the message the user sent and how the reply
// ended. The chat panel calls this for every send, whatever the provider (the agent loop's
// providers and ACP agents alike), so each turn is chat_message_sent followed by exactly one
// of chat_response_completed or chat_response_failed. See dev-docs/analytics.md.
//
// The message, the reply, tool parameters and error messages are never sent: any of them can
// carry the user's prompt or project content. Only sizes, counts and categories are.

import { analytics } from '../utils/analytics'
import type { ProviderId } from './agent/types'

// typed: written in the input. quick_start: the Quick Start dialog's request, sent as it
// arrived. quick_start_edited: that request, changed before it was sent.
export type ChatMessageSource = 'typed' | 'quick_start' | 'quick_start_edited'

export type ChatErrorCategory =
  | 'auth' // the key was refused (401, 403, invalid key)
  | 'rate_limit' // 429, or the provider said it is overloaded
  | 'context_length' // the conversation no longer fits the model's window
  | 'network' // the provider or local endpoint could not be reached
  | 'server' // the provider answered with a 5xx
  | 'disconnected' // the ACP bridge closed the connection
  | 'unknown'

// Characters, bucketed so the length of a prompt cannot be matched back to it
export function messageLengthBucket(length: number): string {
  if (length < 50) return '1-49'
  if (length < 200) return '50-199'
  if (length < 1000) return '200-999'
  if (length < 5000) return '1000-4999'
  return '5000+'
}

// quickStartRequest: the request the Quick Start dialog put in the input, if this is the
// message that followed it
export function messageSource(text: string, quickStartRequest?: string): ChatMessageSource {
  if (!quickStartRequest) return 'typed'
  return text.trim() === quickStartRequest.trim() ? 'quick_start' : 'quick_start_edited'
}

// Read from the error to pick a category, never sent: provider errors quote their response,
// and a response can echo the prompt
export function errorCategory(error: unknown): ChatErrorCategory {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  if (/\b(401|403)\b|authentication|unauthori[sz]ed|invalid[_ ]api[_ ]key|api[_ ]key/i.test(text))
    return 'auth'
  if (/\b(429|529)\b|rate.?limit|overloaded|too many requests/i.test(text)) return 'rate_limit'
  if (/context (length|window)|too long|maximum context|token limit|too many tokens/i.test(text))
    return 'context_length'
  if (/ACP bridge|connection is closed|was shut down/i.test(text)) return 'disconnected'
  if (/failed to fetch|networkerror|could not reach|network error|load failed/i.test(text))
    return 'network'
  if (/\b5\d\d\b/.test(text)) return 'server'
  return 'unknown'
}

// The class name (TypeError, AbortError), never the message
function errorName(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  return /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error'
}

export function trackChatTurn({
  provider,
  model,
  text,
  quickStartRequest,
  turnIndex,
  hasScreenshot,
}: {
  provider: ProviderId
  model: string
  // Read for its length and to compare with quickStartRequest; never sent
  text: string
  quickStartRequest?: string
  // 1 for the first message of the conversation
  turnIndex: number
  hasScreenshot: boolean
}) {
  const common = { provider, model }
  analytics.track('chat_message_sent', {
    ...common,
    source: messageSource(text, quickStartRequest),
    lengthBucket: messageLengthBucket(text.length),
    turnIndex,
    hasScreenshot,
  })

  const startedAt = performance.now()
  let ended = false
  const end = (event: string, extra: Record<string, unknown>) => {
    if (ended) return
    ended = true
    analytics.track(event, {
      ...common,
      turnIndex,
      latencyMs: Math.round(performance.now() - startedAt),
      ...extra,
    })
  }

  return {
    // stopped: the user pressed Stop, and the reply is whatever had arrived by then
    completed: ({ toolCallCount, stopped }: { toolCallCount: number; stopped: boolean }) =>
      end('chat_response_completed', { toolCallCount, stopped }),
    failed: (error: unknown) =>
      end('chat_response_failed', {
        errorCategory: errorCategory(error),
        errorName: errorName(error),
      }),
  }
}
