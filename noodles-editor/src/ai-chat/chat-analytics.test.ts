import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analytics } from '../utils/analytics'
import { errorCategory, messageLengthBucket, messageSource, trackChatTurn } from './chat-analytics'

vi.mock('../utils/analytics', () => ({
  analytics: { track: vi.fn() },
}))

const track = vi.mocked(analytics.track)

// A prompt no tracked property could contain by chance
const PROMPT = 'Color the stations by ridership SECRET-PROMPT-7f3a'

const turn = {
  provider: 'anthropic',
  model: 'claude-test',
  text: PROMPT,
  turnIndex: 1,
  hasScreenshot: false,
} as const

function sentPayloads() {
  return JSON.stringify(track.mock.calls)
}

describe('trackChatTurn', () => {
  beforeEach(() => {
    track.mockClear()
  })

  it('tracks chat_message_sent with sizes and counts, never the text', () => {
    trackChatTurn(turn)
    expect(track).toHaveBeenCalledTimes(1)
    expect(track).toHaveBeenCalledWith('chat_message_sent', {
      provider: 'anthropic',
      model: 'claude-test',
      source: 'typed',
      lengthBucket: '50-199',
      turnIndex: 1,
      hasScreenshot: false,
    })
    expect(sentPayloads()).not.toContain('SECRET-PROMPT')
  })

  it('tracks chat_response_completed with latency and tool calls', () => {
    const tracked = trackChatTurn(turn)
    vi.advanceTimersByTime(1500)
    tracked.completed({ toolCallCount: 3, stopped: false })
    expect(track).toHaveBeenLastCalledWith('chat_response_completed', {
      provider: 'anthropic',
      model: 'claude-test',
      turnIndex: 1,
      latencyMs: 1500,
      toolCallCount: 3,
      stopped: false,
    })
  })

  it('sends a category and class name for a failure, never the error message', () => {
    const tracked = trackChatTurn(turn)
    // Providers quote their response, and a response can echo the prompt
    tracked.failed(new TypeError(`OpenRouter 401: invalid key for request "${PROMPT}"`))
    expect(track).toHaveBeenLastCalledWith(
      'chat_response_failed',
      expect.objectContaining({ errorCategory: 'auth', errorName: 'TypeError' })
    )
    expect(sentPayloads()).not.toContain('SECRET-PROMPT')
    expect(sentPayloads()).not.toContain('invalid key')
  })

  it('ends a turn once', () => {
    const tracked = trackChatTurn(turn)
    tracked.completed({ toolCallCount: 0, stopped: false })
    tracked.failed(new Error('late'))
    tracked.completed({ toolCallCount: 0, stopped: false })
    expect(track.mock.calls.map(call => call[0])).toEqual([
      'chat_message_sent',
      'chat_response_completed',
    ])
  })

  it('drops an error name that is not a plain identifier', () => {
    const error = new Error('boom')
    error.name = PROMPT
    trackChatTurn(turn).failed(error)
    expect(track).toHaveBeenLastCalledWith(
      'chat_response_failed',
      expect.objectContaining({ errorName: 'Error' })
    )
    expect(sentPayloads()).not.toContain('SECRET-PROMPT')
  })
})

describe('messageSource', () => {
  it('tells a Quick Start request sent as it arrived from an edited one', () => {
    expect(messageSource('Map the stations', undefined)).toBe('typed')
    expect(messageSource('Map the stations ', 'Map the stations')).toBe('quick_start')
    expect(messageSource('Map the stations by size', 'Map the stations')).toBe('quick_start_edited')
  })
})

describe('messageLengthBucket', () => {
  it('buckets by characters', () => {
    expect(messageLengthBucket(1)).toBe('1-49')
    expect(messageLengthBucket(49)).toBe('1-49')
    expect(messageLengthBucket(50)).toBe('50-199')
    expect(messageLengthBucket(999)).toBe('200-999')
    expect(messageLengthBucket(1000)).toBe('1000-4999')
    expect(messageLengthBucket(20_000)).toBe('5000+')
  })
})

describe('errorCategory', () => {
  it.each([
    ['Anthropic 401: authentication_error', 'auth'],
    ['OpenRouter 429: Rate limit exceeded', 'rate_limit'],
    ['Overloaded', 'rate_limit'],
    ['prompt is too long: 210000 tokens > 200000 maximum', 'context_length'],
    ['Could not reach http://localhost:11434/v1: connection refused', 'network'],
    ['Failed to fetch', 'network'],
    ['The ACP bridge closed the connection', 'disconnected'],
    ['OpenRouter 502 Bad Gateway', 'server'],
    ['something else', 'unknown'],
  ])('%s is %s', (message, category) => {
    expect(errorCategory(new Error(message))).toBe(category)
  })
})
