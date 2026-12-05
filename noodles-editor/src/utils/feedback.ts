// "Send feedback": answers go to a PostHog survey in API mode, so the form is our own UI.
// With analytics on (or not yet decided) the answers carry the visit's PostHog ids and are linked
// to the session. With analytics declined they carry only the typed answers: no session,
// person, page or device properties.

import posthog from 'posthog-js'
import { create } from 'zustand'
import { analytics } from './analytics'
import { debugAnalytics } from './debug'

// Read on each call, so a build without a survey id, or a test, can leave it out
const apiKeyOf = (): string | undefined => import.meta.env.VITE_POSTHOG_API_KEY || undefined
const hostOf = (): string => import.meta.env.VITE_POSTHOG_HOST || 'https://us.i.posthog.com'
const surveyIdOf = (): string | undefined =>
  import.meta.env.VITE_POSTHOG_FEEDBACK_SURVEY_ID || undefined

// The survey's questions in PostHog, in order. Responses are sent by question index
// ($survey_response, $survey_response_1, ...), so the survey in PostHog must list them the same way.
export const FEEDBACK_QUESTIONS = [
  'What were you trying to do?',
  'How did you find Noodles?',
  'What did you ask it?',
  'Email (optional)',
] as const

export const AI_ASSISTANT_CHOICE = 'ChatGPT / AI assistant'

// The choices of "How did you find Noodles?", as they are spelled in the PostHog survey
export const FOUND_VIA_CHOICES = [
  'Search engine',
  AI_ASSISTANT_CHOICE,
  'GitHub',
  'Social media or a blog',
  'A friend or coworker',
  'Other',
] as const

export type FeedbackSource = 'menu' | 'consent_banner' | 'import_failed' | 'ai_setup_closed'
export type NudgeReason = 'import_failed' | 'ai_setup_closed'

export interface FeedbackAnswers {
  tryingTo: string
  foundVia?: string
  askedAi?: string
  email?: string
}

export const MAX_ANSWER_LENGTH = 2000

// Send feedback is offered only in builds with PostHog and a survey to send to
export function feedbackAvailable(): boolean {
  return Boolean(apiKeyOf() && surveyIdOf())
}

// Whether the user turned analytics off. Undecided users are tracked by default, so they count as on.
export function analyticsDeclined(): boolean {
  return analytics.getConsent()?.enabled === false
}

export function looksLikeEmail(text: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.trim())
}

// The `survey sent` properties for a set of answers. Blank answers are left out, and the
// "What did you ask it?" answer only goes with the AI assistant choice.
export function surveyResponseProperties(
  surveyId: string,
  answers: FeedbackAnswers,
  submissionId: string
): Record<string, string | boolean> {
  const clip = (text: string | undefined) => text?.trim().slice(0, MAX_ANSWER_LENGTH) ?? ''
  const responses = [
    clip(answers.tryingTo),
    clip(answers.foundVia),
    answers.foundVia === AI_ASSISTANT_CHOICE ? clip(answers.askedAi) : '',
    clip(answers.email),
  ]
  const props: Record<string, string | boolean> = {
    $survey_id: surveyId,
    $survey_submission_id: submissionId,
    $survey_completed: true,
  }
  responses.forEach((response, i) => {
    if (response) props[i === 0 ? '$survey_response' : `$survey_response_${i}`] = response
  })
  return props
}

export type SendResult = { ok: true } | { ok: false; reason: 'unavailable' | 'blocked' }

interface VisitIds {
  distinctId: string
  sessionId?: string
}

// This visit's PostHog ids, so a response links to its session and replay. Null when PostHog
// never loaded.
function visitIdsOf(): VisitIds | null {
  try {
    const distinctId = posthog.get_distinct_id()
    if (!distinctId) return null
    return { distinctId, sessionId: posthog.get_session_id() || undefined }
  } catch {
    return null
  }
}

interface SendDeps {
  apiKey?: string
  host?: string
  surveyId?: string
  declined?: boolean
  fetchFn?: typeof fetch
  visitIds?: () => VisitIds | null
  currentUrl?: string
  newId?: () => string
}

// Sends one feedback response and waits for PostHog to accept it, so a blocked or failed request
// shows as failed. Only called from the form's Send button. Sent by fetch rather than
// posthog.capture, which queues the event and can't say whether it arrived.
export async function sendFeedback(
  answers: FeedbackAnswers,
  source: FeedbackSource,
  deps: SendDeps = {}
): Promise<SendResult> {
  const apiKey = deps.apiKey ?? apiKeyOf()
  const host = (deps.host ?? hostOf()).replace(/\/+$/, '')
  const surveyId = deps.surveyId ?? surveyIdOf()
  const declined = deps.declined ?? analyticsDeclined()
  const newId = deps.newId ?? (() => crypto.randomUUID())
  if (!apiKey || !surveyId) return { ok: false, reason: 'unavailable' }

  const props: Record<string, unknown> = surveyResponseProperties(surveyId, answers, newId())
  let distinctId: string
  if (declined) {
    // A one-off event under a fresh anonymous id, with nothing but the answers
    distinctId = newId()
    Object.assign(props, { $process_person_profile: false, $geoip_disable: true })
  } else {
    const visit = (deps.visitIds ?? visitIdsOf)()
    distinctId = visit?.distinctId ?? newId()
    Object.assign(props, {
      feedbackSource: source,
      $current_url: deps.currentUrl ?? window.location.href,
      ...(visit?.sessionId ? { $session_id: visit.sessionId } : {}),
      ...(visit ? {} : { $process_person_profile: false }),
    })
  }

  const fetchFn = deps.fetchFn ?? fetch
  try {
    const res = await fetchFn(`${host}/i/v0/e/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        event: 'survey sent',
        distinct_id: distinctId,
        properties: props,
      }),
    })
    return res.ok ? { ok: true } : { ok: false, reason: 'blocked' }
  } catch (error) {
    debugAnalytics('Feedback send failed:', error)
    return { ok: false, reason: 'blocked' }
  }
}

// PostHog's survey funnel events. Not sent when analytics is declined.
export function trackSurveyEvent(
  event: 'survey shown' | 'survey dismissed',
  source: FeedbackSource
) {
  const surveyId = surveyIdOf()
  if (!surveyId || analyticsDeclined()) return
  try {
    posthog.capture(event, { $survey_id: surveyId, feedbackSource: source })
  } catch (error) {
    debugAnalytics('Survey event failed:', event, error)
  }
}

const NUDGED_KEY = 'noodles-feedback-nudged'

function nudgedThisSession(): boolean {
  try {
    return sessionStorage.getItem(NUDGED_KEY) !== null
  } catch {
    return true // No sessionStorage: can't keep it to once, so don't nudge
  }
}

function markNudged() {
  try {
    sessionStorage.setItem(NUDGED_KEY, '1')
  } catch {}
}

interface FeedbackState {
  open: boolean
  source: FeedbackSource
  // The one-line "Stuck?" link, shown after a failed import or a closed AI setup
  nudge: NudgeReason | null
  openFeedback: (source: FeedbackSource) => void
  closeFeedback: () => void
  // Shows the nudge at most once per browser session
  nudgeFeedback: (reason: NudgeReason) => void
  dismissNudge: () => void
}

export const useFeedbackStore = create<FeedbackState>((set, get) => ({
  open: false,
  source: 'menu',
  nudge: null,
  openFeedback: source => {
    markNudged() // Someone who opened the form doesn't need the nudge
    set({ open: true, source, nudge: null })
  },
  closeFeedback: () => set({ open: false }),
  nudgeFeedback: reason => {
    if (!feedbackAvailable() || get().open || get().nudge || nudgedThisSession()) return
    markNudged()
    set({ nudge: reason })
    analytics.track('feedback_nudge_shown', { reason })
  },
  dismissNudge: () => set({ nudge: null }),
}))

// For callers outside React (import handlers, the chat panel)
export function nudgeFeedback(reason: NudgeReason) {
  useFeedbackStore.getState().nudgeFeedback(reason)
}
