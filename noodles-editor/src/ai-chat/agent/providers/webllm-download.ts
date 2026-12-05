// The WebLLM download as the user sees it: how big it is, how much of it this
// browser already has, how long the rest will take, and what became of it.
//
// What WebLLM itself does (0.2.85, checked against lib/index.js):
//
// - The weights are 20 to 80 shards listed in tensor-cache.json. Each shard goes
//   into the Cache API ("webllm/model") as soon as it arrives, four at a time.
//   A reload loses the shards in flight and keeps the rest; the next load skips
//   what is cached, so a download resumes at shard granularity. It says nothing
//   about having done so: the first reports race through the cached shards.
// - initProgressCallback's `progress` is a 0..1 fraction of the bytes, twice
//   over: once while fetching ("Fetching param cache[...]") and again, from 0,
//   while copying the cached shards onto the GPU ("Loading model from cache[...]").
//   A bar fed the raw fraction fills, empties and fills again.
//
// Nothing here imports the package: the onboarding asks what is cached before
// anyone has chosen a model, and the package is the largest dependency there is.

import { analytics } from '../../../utils/analytics'
import type { DownloadProgress } from '../types'

const MODEL_CACHE = 'webllm/model'
const MB = 1_000_000

// The estimate before any byte has arrived. Shown with its basis ("at 50 Mbps"),
// since a guess at someone else's connection is only useful labeled as one.
export const ASSUMED_MBPS = 50

export interface CachedDownload {
  cachedMb: number
  totalMb: number
}

interface TensorCacheManifest {
  records?: Array<{ dataPath?: string; nbytes?: number }>
}

// How much of a model's weights this browser already holds. Null when it holds
// none, or when the Cache API is unavailable (an insecure origin). Reads the
// manifest WebLLM cached with the shards, so the sizes are exact.
export async function cachedDownload(
  modelId: string,
  storage: CacheStorage | undefined = globalThis.caches
): Promise<CachedDownload | null> {
  try {
    // has() first: open() would create the cache just to find it empty
    if (!storage || !(await storage.has(MODEL_CACHE))) return null
    const cache = await storage.open(MODEL_CACHE)
    const urls = new Set((await cache.keys()).map(request => request.url))
    const manifestUrl = [...urls].find(
      url => url.includes(`/${modelId}/`) && url.endsWith('/tensor-cache.json')
    )
    if (!manifestUrl) return null
    const manifest = (await (await cache.match(manifestUrl))?.json()) as
      | TensorCacheManifest
      | undefined
    const base = manifestUrl.slice(0, -'tensor-cache.json'.length)
    let cachedBytes = 0
    let totalBytes = 0
    for (const record of manifest?.records ?? []) {
      const bytes = record.nbytes ?? 0
      totalBytes += bytes
      if (record.dataPath && urls.has(base + record.dataPath)) cachedBytes += bytes
    }
    if (!totalBytes || !cachedBytes) return null
    return { cachedMb: cachedBytes / MB, totalMb: totalBytes / MB }
  } catch {
    return null
  }
}

export function estimateDownloadSeconds(mb: number, mbps = ASSUMED_MBPS): number {
  return (mb * 8) / mbps
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return 'under a minute'
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `about ${minutes} min`
  return `about ${Math.round(minutes / 60)} h`
}

// "0.4 of 2.4 GB"
export function formatMbOf(loadedMb: number, totalMb: number): string {
  return `${(loadedMb / 1000).toFixed(1)} of ${(totalMb / 1000).toFixed(1)} GB`
}

export interface InitReport {
  progress: number
  text: string
}

// The rate over the last RATE_WINDOW_MS, shown once it spans RATE_MIN_SPAN_MS.
// A window rather than the average since the start so that the burst through
// cached shards after a reload ages out instead of promising a minute that is
// really ten.
const RATE_WINDOW_MS = 30_000
const RATE_MIN_SPAN_MS = 5_000

// Turns WebLLM's reports into one progress the panel can show: bytes during
// the download, then a separate GPU phase, and a time left from the recent rate.
export class WebLLMLoadTracker {
  private phase: 'download' | 'gpu' = 'download'
  private samples: Array<{ at: number; mb: number }> = []

  constructor(
    private readonly totalMb: number,
    private readonly resumedMb = 0
  ) {}

  update(report: InitReport, now: number): DownloadProgress {
    if (/^Loading model from cache|shader modules|^Finish loading/.test(report.text)) {
      this.phase = 'gpu'
    }
    const fraction = Math.min(Math.max(report.progress, 0), 1)
    const base = { loaded: fraction, total: 1, totalMb: this.totalMb, resumedMb: this.resumedMb }
    if (this.phase === 'gpu') return { ...base, phase: 'gpu' }

    const loadedMb = fraction * this.totalMb
    // Each of WebLLM's four fetch loops walks its shards in order, so after a
    // reload the cached ones come first, all at once. They are not a rate.
    if (loadedMb >= this.resumedMb) this.samples.push({ at: now, mb: loadedMb })
    while (this.samples.length > 2 && now - this.samples[1].at >= RATE_WINDOW_MS) {
      this.samples.shift()
    }
    const first = this.samples[0]
    const span = first ? now - first.at : 0
    const rate = span >= RATE_MIN_SPAN_MS ? (loadedMb - first.mb) / span : 0
    const secondsLeft = rate > 0 ? (this.totalMb - loadedMb) / rate / 1000 : undefined
    return { ...base, phase: 'download', loadedMb, secondsLeft }
  }
}

// webllm_download_started, then exactly one of webllm_download_finished or
// webllm_download_abandoned. Only for a load with something left to fetch: a
// model already in the cache is not a download, and ai_provider_load covers it.
export class WebLLMDownloadReport {
  private readonly startedAt: number
  private downloadedAt: number | null = null
  private loadedMb = 0
  private done = false
  private readonly onPageHide = () => this.abandon()

  constructor(
    private readonly props: { model: string; sizeMb: number; resumedMb: number },
    private readonly now: () => number = () => performance.now()
  ) {
    this.startedAt = now()
    this.loadedMb = props.resumedMb
    analytics.track('webllm_download_started', this.base())
    // Capture phase, so this runs before PostHog's own pagehide handler sends
    // its queue with sendBeacon; a bubbling listener's event would miss it
    window.addEventListener('pagehide', this.onPageHide, { capture: true })
  }

  progress(progress: DownloadProgress): void {
    if (progress.phase === 'download' && progress.loadedMb !== undefined) {
      this.loadedMb = progress.loadedMb
    } else if (progress.phase === 'gpu' && this.downloadedAt === null) {
      this.downloadedAt = this.now()
      this.loadedMb = this.props.sizeMb
    }
  }

  finish(outcome: 'loaded' | 'failed'): void {
    if (!this.close()) return
    analytics.track('webllm_download_finished', {
      ...this.base(),
      outcome,
      downloadSeconds:
        this.downloadedAt === null ? undefined : this.seconds(this.downloadedAt - this.startedAt),
      durationSeconds: this.seconds(this.now() - this.startedAt),
    })
  }

  // The tab closed or reloaded before the model was ready
  abandon(): void {
    if (!this.close()) return
    analytics.track('webllm_download_abandoned', {
      ...this.base(),
      downloadedMb: Math.round(this.loadedMb),
      percent: this.props.sizeMb ? Math.round((this.loadedMb / this.props.sizeMb) * 100) : 0,
      phase: this.downloadedAt === null ? 'download' : 'gpu',
      durationSeconds: this.seconds(this.now() - this.startedAt),
    })
  }

  private close(): boolean {
    if (this.done) return false
    this.done = true
    window.removeEventListener('pagehide', this.onPageHide, { capture: true })
    return true
  }

  private base() {
    return {
      model: this.props.model,
      sizeMb: Math.round(this.props.sizeMb),
      resumedMb: Math.round(this.props.resumedMb),
    }
  }

  private seconds(ms: number): number {
    return Math.round(ms / 1000)
  }
}
