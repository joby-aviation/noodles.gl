import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { analytics } from './analytics'
import {
  AI_ASSISTANT_CHOICE,
  feedbackAvailable,
  looksLikeEmail,
  nudgeFeedback,
  sendFeedback,
  surveyResponseProperties,
  useFeedbackStore,
} from './feedback'

const answers = {
  tryingTo: '  Map my stores from a spreadsheet  ',
  foundVia: AI_ASSISTANT_CHOICE,
  askedAi: 'tool to map a csv',
  email: 'me@example.com',
}

describe('feedback', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    vi.stubEnv('VITE_POSTHOG_API_KEY', 'phc_test')
    vi.stubEnv('VITE_POSTHOG_FEEDBACK_SURVEY_ID', 'survey-1')
    useFeedbackStore.setState({ open: false, source: 'menu', nudge: null })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('should be available only with an API key and a survey id', () => {
    expect(feedbackAvailable()).toBe(true)
    vi.stubEnv('VITE_POSTHOG_FEEDBACK_SURVEY_ID', '')
    expect(feedbackAvailable()).toBe(false)
  })

  it('should send responses by question index and leave out blank answers', () => {
    expect(surveyResponseProperties('s', answers, 'sub-1')).toEqual({
      $survey_id: 's',
      $survey_submission_id: 'sub-1',
      $survey_completed: true,
      $survey_response: 'Map my stores from a spreadsheet',
      $survey_response_1: AI_ASSISTANT_CHOICE,
      $survey_response_2: 'tool to map a csv',
      $survey_response_3: 'me@example.com',
    })
    expect(surveyResponseProperties('s', { tryingTo: 'x', foundVia: '' }, 'sub-2')).toEqual({
      $survey_id: 's',
      $survey_submission_id: 'sub-2',
      $survey_completed: true,
      $survey_response: 'x',
    })
  })

  it('should drop the "What did you ask it?" answer unless the AI assistant was chosen', () => {
    const props = surveyResponseProperties('s', { ...answers, foundVia: 'GitHub' }, 'sub')
    expect(props.$survey_response_1).toBe('GitHub')
    expect(props.$survey_response_2).toBeUndefined()
  })

  it('should check emails loosely', () => {
    expect(looksLikeEmail('a@b.co')).toBe(true)
    expect(looksLikeEmail('not an email')).toBe(false)
  })

  it('should capture through PostHog with the session when analytics is on', async () => {
    const capture = vi.fn(() => ({ uuid: 'x' }))
    const fetchFn = vi.fn()
    const result = await sendFeedback(answers, 'menu', {
      declined: false,
      capture,
      fetchFn,
      newId: () => 'sub',
    })
    expect(result).toEqual({ ok: true })
    expect(fetchFn).not.toHaveBeenCalled()
    expect(capture).toHaveBeenCalledWith(
      'survey sent',
      expect.objectContaining({ $survey_id: 'survey-1', feedbackSource: 'menu' })
    )
  })

  it('should report a send PostHog dropped', async () => {
    const result = await sendFeedback(answers, 'menu', {
      declined: false,
      capture: () => undefined,
    })
    expect(result).toEqual({ ok: false, reason: 'blocked' })
  })

  it('should send only the typed answers when analytics is declined', async () => {
    const capture = vi.fn()
    const fetchFn = vi.fn(async () => new Response('{}', { status: 200 }))
    const result = await sendFeedback(answers, 'import_failed', {
      declined: true,
      host: 'https://ph.example/',
      capture,
      fetchFn,
      newId: () => 'anon',
    })
    expect(result).toEqual({ ok: true })
    expect(capture).not.toHaveBeenCalled()
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://ph.example/i/v0/e/')
    const body = JSON.parse(init.body as string)
    expect(body).toEqual({
      api_key: 'phc_test',
      event: 'survey sent',
      distinct_id: 'anon',
      properties: {
        $survey_id: 'survey-1',
        $survey_submission_id: 'anon',
        $survey_completed: true,
        $survey_response: 'Map my stores from a spreadsheet',
        $survey_response_1: AI_ASSISTANT_CHOICE,
        $survey_response_2: 'tool to map a csv',
        $survey_response_3: 'me@example.com',
        $process_person_profile: false,
        $geoip_disable: true,
      },
    })
  })

  it('should report a failed request when analytics is declined', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const result = await sendFeedback(answers, 'menu', { declined: true, fetchFn })
    expect(result).toEqual({ ok: false, reason: 'blocked' })
  })

  it('should send nothing without a survey id', async () => {
    const fetchFn = vi.fn()
    const result = await sendFeedback(answers, 'menu', { surveyId: '', declined: true, fetchFn })
    expect(result).toEqual({ ok: false, reason: 'unavailable' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('should nudge at most once per session', () => {
    const track = vi.spyOn(analytics, 'track').mockImplementation(() => {})
    nudgeFeedback('import_failed')
    expect(useFeedbackStore.getState().nudge).toBe('import_failed')
    expect(track).toHaveBeenCalledWith('feedback_nudge_shown', { reason: 'import_failed' })

    useFeedbackStore.getState().dismissNudge()
    nudgeFeedback('ai_setup_closed')
    expect(useFeedbackStore.getState().nudge).toBeNull()
  })

  it('should not nudge someone who already opened the form', () => {
    useFeedbackStore.getState().openFeedback('menu')
    useFeedbackStore.getState().closeFeedback()
    nudgeFeedback('import_failed')
    expect(useFeedbackStore.getState().nudge).toBeNull()
  })

  it('should not nudge without a survey to send to', () => {
    vi.stubEnv('VITE_POSTHOG_FEEDBACK_SURVEY_ID', '')
    nudgeFeedback('import_failed')
    expect(useFeedbackStore.getState().nudge).toBeNull()
  })
})
