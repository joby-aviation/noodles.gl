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

  const okFetch = () => vi.fn(async () => new Response('{}', { status: 200 }))
  const bodyOf = (fetchFn: ReturnType<typeof okFetch>) =>
    JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)

  it("should send with the visit's PostHog ids when analytics is on", async () => {
    const fetchFn = okFetch()
    const result = await sendFeedback(answers, 'menu', {
      declined: false,
      fetchFn,
      visitIds: () => ({ distinctId: 'person-1', sessionId: 'session-1' }),
      currentUrl: 'https://app.noodles.gl/examples/nyc-taxis',
      newId: () => 'sub',
    })
    expect(result).toEqual({ ok: true })
    const body = bodyOf(fetchFn)
    expect(body.distinct_id).toBe('person-1')
    expect(body.properties).toMatchObject({
      $survey_id: 'survey-1',
      $survey_response: 'Map my stores from a spreadsheet',
      feedbackSource: 'menu',
      $session_id: 'session-1',
      $current_url: 'https://app.noodles.gl/examples/nyc-taxis',
    })
    expect(body.properties.$process_person_profile).toBeUndefined()
  })

  it('should still send, unlinked, when PostHog never loaded', async () => {
    const fetchFn = okFetch()
    await sendFeedback(answers, 'menu', {
      declined: false,
      fetchFn,
      visitIds: () => null,
      newId: () => 'anon',
    })
    const body = bodyOf(fetchFn)
    expect(body.distinct_id).toBe('anon')
    expect(body.properties.$session_id).toBeUndefined()
    expect(body.properties.$process_person_profile).toBe(false)
  })

  it('should report a send PostHog rejected', async () => {
    const fetchFn = vi.fn(async () => new Response('', { status: 503 }))
    const result = await sendFeedback(answers, 'menu', {
      declined: false,
      fetchFn,
      visitIds: () => ({ distinctId: 'p' }),
    })
    expect(result).toEqual({ ok: false, reason: 'blocked' })
  })

  it('should send only the typed answers when analytics is declined', async () => {
    const fetchFn = okFetch()
    const visitIds = vi.fn(() => ({ distinctId: 'person-1', sessionId: 'session-1' }))
    const result = await sendFeedback(answers, 'import_failed', {
      declined: true,
      host: 'https://ph.example/',
      visitIds,
      fetchFn,
      newId: () => 'anon',
    })
    expect(result).toEqual({ ok: true })
    expect(visitIds).not.toHaveBeenCalled()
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
