import type { WebLLMModel } from '../agent/providers/webllm'
import { formatDuration, formatMbOf } from '../agent/providers/webllm-download'
import type { DownloadProgress } from '../agent/types'
import styles from '../chat-panel.module.css'

interface ModelDownloadStatusProps {
  progress: DownloadProgress
  model: WebLLMModel | undefined
  // Hides the panel. The load goes on: the panel stays mounted while hidden.
  onHide: () => void
}

// A local model's first load is minutes of download, so this says how far along
// it is, how long is left, and that nothing else has to wait for it
export function ModelDownloadStatus({ progress, model, onHide }: ModelDownloadStatusProps) {
  const name = model?.label.replace(/^Local \w+: /, '') ?? 'the model'
  const resumedMb = progress.resumedMb ?? 0
  const totalMb = progress.totalMb ?? 0

  // The GPU step can still take a minute, and this view has no other way out
  const hide = (
    <button type="button" className={styles.downloadHide} onClick={onHide}>
      Hide panel
    </button>
  )

  if (progress.phase === 'gpu') {
    return (
      <div className={styles.downloadStatus}>
        <p className={styles.downloadTitle}>Loading {name} onto your GPU</p>
        <progress
          className={styles.downloadProgress}
          value={progress.loaded}
          max={progress.total}
          aria-label="Loading onto the GPU"
        />
        <p className={styles.downloadNote}>
          The download is done and saved in this browser. This last step takes a few seconds to a
          minute.
        </p>
        {hide}
      </div>
    )
  }

  const loadedMb = progress.loadedMb ?? 0
  const timeLeft =
    progress.secondsLeft === undefined
      ? 'working out the time left'
      : `${formatDuration(progress.secondsLeft)} left`

  return (
    <div className={styles.downloadStatus}>
      <p className={styles.downloadTitle}>Downloading {name}</p>
      <progress
        className={styles.downloadProgress}
        value={progress.loaded}
        max={progress.total}
        aria-label="Model download"
      />
      <p className={styles.downloadFigures}>
        {totalMb > 0 ? `${formatMbOf(loadedMb, totalMb)}, ` : ''}
        {timeLeft}
      </p>
      {resumedMb > 0 && (
        <p className={styles.downloadNote}>
          Picked up where it left off: {formatMbOf(resumedMb, totalMb)} was already saved in this
          browser.
        </p>
      )}
      <p className={styles.downloadNote}>
        You can keep building the graph while it downloads, or hide this panel; the download keeps
        going. It is saved in this browser, so it happens once, and a reload picks up where it
        stopped.
      </p>
      {hide}
    </div>
  )
}
