import { useEffect, useState } from 'react'
import { analytics } from '../utils/analytics'
import { feedbackAvailable, useFeedbackStore } from '../utils/feedback'
import s from './analytics-consent-banner.module.css'

// Only shown on the production domain. `isProduction` is for tests.
export function AnalyticsConsentBanner({
  isProduction = window.location.hostname === 'noodles.gl',
}: {
  isProduction?: boolean
}) {
  const [showBanner, setShowBanner] = useState(false)
  const openFeedback = useFeedbackStore(state => state.openFeedback)

  useEffect(() => {
    // Only show banner if user hasn't made a choice yet
    const hasSeenPrompt = analytics.hasSeenConsentPrompt()

    setShowBanner(isProduction && !hasSeenPrompt)
  }, [isProduction])

  const handleAccept = () => {
    analytics.setConsent(true)
    setShowBanner(false)
  }

  const handleDecline = () => {
    analytics.setConsent(false)
    setShowBanner(false)
  }

  if (!showBanner) {
    return null
  }

  return (
    <div className={s.banner}>
      {/* Speech bubble arrow pointing up toward logo */}
      <div className={s.arrow} />
      <div className={s.arrowFill} />

      <p className={s.text}>
        <strong>Help improve Noodles</strong>
        <br />
        <span className={s.secondaryText}>
          We use privacy-preserving analytics. No personal data collected.{' '}
          <a
            href="https://noodles.gl/privacy"
            target="_blank"
            rel="noopener noreferrer"
            className={s.link}
          >
            Privacy policy
          </a>
        </span>
      </p>
      <div className={s.actions}>
        {/* Not a consent choice: the banner stays until Accept or Decline */}
        {feedbackAvailable() && (
          <button
            type="button"
            onClick={() => openFeedback('consent_banner')}
            className={s.feedbackLink}
          >
            Have feedback?
          </button>
        )}
        <button type="button" onClick={handleDecline} className={s.declineButton}>
          Decline
        </button>
        <button type="button" onClick={handleAccept} className={s.acceptButton}>
          Accept
        </button>
      </div>
    </div>
  )
}
