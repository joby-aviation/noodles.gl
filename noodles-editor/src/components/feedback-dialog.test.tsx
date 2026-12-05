import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { analytics } from '../utils/analytics'
import { AI_ASSISTANT_CHOICE, useFeedbackStore } from '../utils/feedback'
import { AnalyticsConsentBanner } from './analytics-consent-banner'
import { FeedbackDialog, FeedbackNudge } from './feedback-dialog'

describe('FeedbackDialog', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    vi.stubEnv('VITE_POSTHOG_API_KEY', 'phc_test')
    vi.stubEnv('VITE_POSTHOG_FEEDBACK_SURVEY_ID', 'survey-1')
    useFeedbackStore.setState({ open: false, source: 'menu', nudge: null })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  const openDialog = (source: 'menu' | 'import_failed' = 'menu') =>
    act(() => useFeedbackStore.getState().openFeedback(source))

  it('should send the answers on Send and thank the user', async () => {
    const send = vi.fn(async () => ({ ok: true as const }))
    render(<FeedbackDialog send={send} />)
    openDialog()

    const sendButton = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement
    expect(sendButton.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('What were you trying to do?'), {
      target: { value: 'Animate flight paths' },
    })
    fireEvent.click(screen.getByLabelText(AI_ASSISTANT_CHOICE))
    fireEvent.change(screen.getByLabelText(/What did you ask it\?/), {
      target: { value: 'map animation tool' },
    })
    expect(send).not.toHaveBeenCalled()

    await act(async () => fireEvent.click(sendButton))
    expect(send).toHaveBeenCalledWith(
      {
        tryingTo: 'Animate flight paths',
        foundVia: AI_ASSISTANT_CHOICE,
        askedAi: 'map animation tool',
        email: '',
      },
      'menu'
    )
    expect(screen.getByText('Thanks, your note was sent.')).toBeTruthy()
  })

  it('should leave a reopened form alone when an earlier send finishes', async () => {
    let finish: (r: { ok: true }) => void = () => {}
    const send = vi.fn(() => new Promise<{ ok: true }>(resolve => (finish = resolve)))
    render(<FeedbackDialog send={send} />)
    openDialog()
    fireEvent.change(screen.getByLabelText('What were you trying to do?'), {
      target: { value: 'first note' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    act(() => useFeedbackStore.getState().closeFeedback())
    openDialog()
    fireEvent.change(screen.getByLabelText('What were you trying to do?'), {
      target: { value: 'second note' },
    })
    await act(async () => finish({ ok: true }))

    expect(screen.queryByText('Thanks, your note was sent.')).toBeNull()
    expect(
      (screen.getByLabelText('What were you trying to do?') as HTMLTextAreaElement).value
    ).toBe('second note')
  })

  it('should ask what they asked the AI only after that choice', () => {
    render(<FeedbackDialog send={vi.fn()} />)
    openDialog()
    expect(screen.queryByLabelText(/What did you ask it\?/)).toBeNull()
    fireEvent.click(screen.getByLabelText('GitHub'))
    expect(screen.queryByLabelText(/What did you ask it\?/)).toBeNull()
    fireEvent.click(screen.getByLabelText(AI_ASSISTANT_CHOICE))
    expect(screen.getByLabelText(/What did you ask it\?/)).toBeTruthy()
  })

  it('should not send with an invalid email', () => {
    render(<FeedbackDialog send={vi.fn()} />)
    openDialog()
    fireEvent.change(screen.getByLabelText('What were you trying to do?'), {
      target: { value: 'x' },
    })
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'nope' } })
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('should say only typed answers are sent when analytics was declined', () => {
    localStorage.setItem(
      'noodles-analytics-consent',
      JSON.stringify({ enabled: false, timestamp: '', version: 1 })
    )
    render(<FeedbackDialog send={vi.fn()} />)
    openDialog()
    expect(screen.getByText(/this sends only what you type here/)).toBeTruthy()
  })

  it('should show an error when the send is blocked', async () => {
    const send = vi.fn(async () => ({ ok: false as const, reason: 'blocked' as const }))
    render(<FeedbackDialog send={send} />)
    openDialog()
    fireEvent.change(screen.getByLabelText('What were you trying to do?'), {
      target: { value: 'x' },
    })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })))
    expect(screen.getByRole('alert').textContent).toContain("Couldn't send")
  })

  it('should render nothing in a build without a survey', () => {
    vi.stubEnv('VITE_POSTHOG_FEEDBACK_SURVEY_ID', '')
    render(<FeedbackDialog send={vi.fn()} />)
    openDialog()
    expect(screen.queryByText('Send feedback')).toBeNull()
  })
})

describe('FeedbackNudge', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.stubEnv('VITE_POSTHOG_API_KEY', 'phc_test')
    vi.stubEnv('VITE_POSTHOG_FEEDBACK_SURVEY_ID', 'survey-1')
    vi.spyOn(analytics, 'track').mockImplementation(() => {})
    useFeedbackStore.setState({ open: false, source: 'menu', nudge: null })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('should open the form from the nudge with the nudge as the source', () => {
    render(<FeedbackNudge />)
    act(() => useFeedbackStore.getState().nudgeFeedback('import_failed'))
    fireEvent.click(
      screen.getByRole('button', { name: 'Stuck? Tell us what you were trying to do' })
    )
    expect(useFeedbackStore.getState()).toMatchObject({ open: true, source: 'import_failed' })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('should go away when dismissed', () => {
    render(<FeedbackNudge />)
    act(() => useFeedbackStore.getState().nudgeFeedback('ai_setup_closed'))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('AnalyticsConsentBanner feedback link', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.stubEnv('VITE_POSTHOG_API_KEY', 'phc_test')
    vi.stubEnv('VITE_POSTHOG_FEEDBACK_SURVEY_ID', 'survey-1')
    useFeedbackStore.setState({ open: false, source: 'menu', nudge: null })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('should open the form without making a consent choice', () => {
    const setConsent = vi.spyOn(analytics, 'setConsent')
    render(<AnalyticsConsentBanner isProduction />)
    fireEvent.click(screen.getByRole('button', { name: 'Have feedback?' }))
    expect(useFeedbackStore.getState()).toMatchObject({ open: true, source: 'consent_banner' })
    expect(setConsent).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
  })
})
