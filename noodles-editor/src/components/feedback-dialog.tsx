import * as Dialog from '@radix-ui/react-dialog'
import { Cross2Icon } from '@radix-ui/react-icons'
import { useEffect, useRef, useState } from 'react'
import {
  AI_ASSISTANT_CHOICE,
  analyticsDeclined,
  type FeedbackSource,
  FOUND_VIA_CHOICES,
  feedbackAvailable,
  looksLikeEmail,
  MAX_ANSWER_LENGTH,
  type SendResult,
  sendFeedback,
  trackSurveyEvent,
  useFeedbackStore,
} from '../utils/feedback'
import s from './feedback-dialog.module.css'

type Status = 'editing' | 'sending' | 'sent' | 'failed'

interface FeedbackDialogProps {
  // For tests: replaces the PostHog send
  send?: (
    answers: Parameters<typeof sendFeedback>[0],
    source: FeedbackSource
  ) => Promise<SendResult>
}

// The "Send feedback" form. Lives at the app root; the Noodles menu, the consent banner and the
// "Stuck?" link open it through useFeedbackStore.
export function FeedbackDialog({ send = sendFeedback }: FeedbackDialogProps) {
  const open = useFeedbackStore(st => st.open)
  const source = useFeedbackStore(st => st.source)
  const closeFeedback = useFeedbackStore(st => st.closeFeedback)

  const [tryingTo, setTryingTo] = useState('')
  const [foundVia, setFoundVia] = useState('')
  const [askedAi, setAskedAi] = useState('')
  const [email, setEmail] = useState('')
  const [status, setStatus] = useState<Status>('editing')
  const [declined, setDeclined] = useState(false)
  const sent = useRef(false)
  // Counts openings, so a send that finishes after the form was closed leaves the next one alone
  const opening = useRef(0)

  // Fresh form each time it opens; consent can change between opens
  useEffect(() => {
    if (!open) return
    opening.current += 1
    setTryingTo('')
    setFoundVia('')
    setAskedAi('')
    setEmail('')
    setStatus('editing')
    setDeclined(analyticsDeclined())
    sent.current = false
    trackSurveyEvent('survey shown', source)
  }, [open, source])

  if (!feedbackAvailable()) return null

  const emailInvalid = email.trim() !== '' && !looksLikeEmail(email)
  const canSend = tryingTo.trim() !== '' && !emailInvalid && status !== 'sending'

  const handleOpenChange = (next: boolean) => {
    if (next) return
    if (!sent.current) trackSurveyEvent('survey dismissed', source)
    closeFeedback()
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSend) return
    setStatus('sending')
    const thisOpening = opening.current
    const result = await send({ tryingTo, foundVia, askedAi, email }, source)
    if (thisOpening !== opening.current || !useFeedbackStore.getState().open) return
    if (result.ok) {
      sent.current = true
      setStatus('sent')
    } else {
      setStatus('failed')
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={s.overlay} />
        <Dialog.Content className={s.content} aria-describedby={undefined}>
          <div className={s.header}>
            <Dialog.Title className={s.title}>Send feedback</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className={s.closeButton} aria-label="Close">
                <Cross2Icon />
              </button>
            </Dialog.Close>
          </div>

          {status === 'sent' ? (
            <div className={s.body}>
              <p className={s.thanks}>Thanks, your note was sent.</p>
              <div className={s.actions}>
                <Dialog.Close asChild>
                  <button type="button" className={s.primaryButton}>
                    Done
                  </button>
                </Dialog.Close>
              </div>
            </div>
          ) : (
            <form className={s.body} onSubmit={handleSubmit}>
              <label className={s.field}>
                <span className={s.label}>What were you trying to do?</span>
                <textarea
                  className={s.textarea}
                  value={tryingTo}
                  onChange={e => setTryingTo(e.target.value)}
                  maxLength={MAX_ANSWER_LENGTH}
                  rows={4}
                  placeholder="For example: map my store locations from a spreadsheet"
                  // biome-ignore lint/a11y/noAutofocus: the form has one main question
                  autoFocus
                />
              </label>

              <fieldset className={s.fieldset}>
                <legend className={s.label}>How did you find Noodles?</legend>
                <div className={s.choices}>
                  {FOUND_VIA_CHOICES.map(choice => (
                    <label key={choice} className={s.choice}>
                      <input
                        type="radio"
                        name="found-via"
                        value={choice}
                        checked={foundVia === choice}
                        onChange={() => setFoundVia(choice)}
                      />
                      {choice}
                    </label>
                  ))}
                </div>
              </fieldset>

              {foundVia === AI_ASSISTANT_CHOICE && (
                <label className={s.field}>
                  <span className={s.label}>
                    What did you ask it? <span className={s.optional}>Optional</span>
                  </span>
                  <input
                    className={s.input}
                    value={askedAi}
                    onChange={e => setAskedAi(e.target.value)}
                    maxLength={MAX_ANSWER_LENGTH}
                    placeholder="For example: a tool to animate flight paths on a map"
                  />
                </label>
              )}

              <label className={s.field}>
                <span className={s.label}>
                  Email <span className={s.optional}>Optional, if you'd like a reply</span>
                </span>
                <input
                  className={s.input}
                  type="email"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  maxLength={320}
                  aria-invalid={emailInvalid}
                />
              </label>

              <p className={s.notice}>
                {declined
                  ? 'You turned analytics off, so this sends only what you type here, and only when you press Send. Nothing about your session goes with it.'
                  : "Your answers are linked to this visit's usage analytics, so we can see where things went wrong."}{' '}
                <a
                  href="https://noodles.gl/privacy"
                  target="_blank"
                  rel="noopener noreferrer"
                  className={s.link}
                >
                  Privacy policy
                </a>
              </p>

              {status === 'failed' && (
                <p className={s.error} role="alert">
                  Couldn't send. An ad blocker may be blocking it. You can also open an issue on{' '}
                  <a
                    href="https://github.com/joby-aviation/noodles.gl/issues"
                    target="_blank"
                    rel="noopener noreferrer"
                    className={s.link}
                  >
                    GitHub
                  </a>
                  .
                </p>
              )}

              <div className={s.actions}>
                <Dialog.Close asChild>
                  <button type="button" className={s.secondaryButton}>
                    Cancel
                  </button>
                </Dialog.Close>
                <button type="submit" className={s.primaryButton} disabled={!canSend}>
                  {status === 'sending' ? 'Sending…' : 'Send'}
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

// The one-line "Stuck?" link after a failed import or a closed AI setup
export function FeedbackNudge() {
  const nudge = useFeedbackStore(st => st.nudge)
  const openFeedback = useFeedbackStore(st => st.openFeedback)
  const dismissNudge = useFeedbackStore(st => st.dismissNudge)
  if (!nudge) return null

  return (
    <div className={s.nudge} role="status">
      <button type="button" className={s.nudgeLink} onClick={() => openFeedback(nudge)}>
        Stuck? Tell us what you were trying to do
      </button>
      <button type="button" className={s.nudgeClose} onClick={dismissNudge} aria-label="Dismiss">
        <Cross2Icon />
      </button>
    </div>
  )
}
