import { afterEach, describe, expect, it, vi } from 'vitest'
import { analytics } from '../../../utils/analytics'
import {
  cachedDownload,
  estimateDownloadSeconds,
  formatDuration,
  WebLLMDownloadReport,
  WebLLMLoadTracker,
} from './webllm-download'

vi.mock('../../../utils/analytics', () => ({
  analytics: { track: vi.fn() },
}))

afterEach(() => {
  vi.mocked(analytics.track).mockClear()
})

const MODEL = 'Qwen3.5-4B-q4f16_1-MLC'
const BASE = `https://huggingface.co/mlc-ai/${MODEL}/resolve/main/`

// A Cache API holding a manifest of `shards` shards of 100 MB each, the first
// `cached` of them present, as WebLLM leaves it after an interrupted download
function fakeStorage(options: { shards: number; cached: number; manifest?: boolean }) {
  const records = Array.from({ length: options.shards }, (_, i) => ({
    dataPath: `params_shard_${i}.bin`,
    nbytes: 100_000_000,
  }))
  const urls = [
    ...(options.manifest === false ? [] : [`${BASE}tensor-cache.json`]),
    ...records.slice(0, options.cached).map(record => BASE + record.dataPath),
    // Another model's shard, which must not count
    'https://huggingface.co/mlc-ai/Qwen3.5-2B-q4f16_1-MLC/resolve/main/params_shard_0.bin',
  ]
  const open = vi.fn(async () => ({
    keys: async () => urls.map(url => new Request(url)),
    match: async () => new Response(JSON.stringify({ records })),
  }))
  return { has: vi.fn(async () => true), open } as unknown as CacheStorage & {
    open: typeof open
  }
}

describe('cachedDownload', () => {
  it('sums the shards this browser holds against the manifest', async () => {
    const storage = fakeStorage({ shards: 10, cached: 4 })

    expect(await cachedDownload(MODEL, storage)).toEqual({ cachedMb: 400, totalMb: 1000 })
  })

  it('reports a complete download as all of it', async () => {
    expect(await cachedDownload(MODEL, fakeStorage({ shards: 3, cached: 3 }))).toEqual({
      cachedMb: 300,
      totalMb: 300,
    })
  })

  it('is null when nothing of the model has arrived', async () => {
    expect(await cachedDownload(MODEL, fakeStorage({ shards: 3, cached: 0 }))).toBeNull()
    expect(
      await cachedDownload(MODEL, fakeStorage({ shards: 3, cached: 0, manifest: false }))
    ).toBeNull()
  })

  it('does not create the cache to find out it is empty', async () => {
    const storage = fakeStorage({ shards: 3, cached: 3 })
    vi.mocked(storage.has).mockResolvedValue(false)

    expect(await cachedDownload(MODEL, storage)).toBeNull()
    expect(storage.open).not.toHaveBeenCalled()
  })

  it('is null without the Cache API', async () => {
    expect(await cachedDownload(MODEL, undefined)).toBeNull()
  })
})

describe('download time', () => {
  it('estimates from the size at 50 Mbps', () => {
    expect(estimateDownloadSeconds(2390)).toBeCloseTo(382.4)
    expect(formatDuration(estimateDownloadSeconds(2390))).toBe('about 6 min')
  })

  it('rounds to what a person reads', () => {
    expect(formatDuration(20)).toBe('under a minute')
    expect(formatDuration(150)).toBe('about 3 min')
    expect(formatDuration(3 * 3600)).toBe('about 3 h')
  })
})

const fetching = (progress: number) => ({ progress, text: 'Fetching param cache[3/40]: ...' })

describe('WebLLMLoadTracker', () => {
  it('reports the download in megabytes', () => {
    const tracker = new WebLLMLoadTracker(2000)

    expect(tracker.update(fetching(0.25), 0)).toMatchObject({
      phase: 'download',
      loaded: 0.25,
      total: 1,
      loadedMb: 500,
      totalMb: 2000,
    })
  })

  it('keeps the GPU copy apart from the download it follows', () => {
    // WebLLM starts its fraction over for the copy, which would empty the bar
    const tracker = new WebLLMLoadTracker(2000)
    tracker.update(fetching(1), 0)

    const copying = tracker.update(
      { progress: 0.1, text: 'Loading model from cache[4/40]: 200MB loaded.' },
      1000
    )
    expect(copying).toMatchObject({ phase: 'gpu', loaded: 0.1 })
    expect(copying.loadedMb).toBeUndefined()
    // and stays there through the shader and finish reports
    expect(tracker.update({ progress: 1, text: 'Finish loading on WebGPU' }, 2000).phase).toBe(
      'gpu'
    )
  })

  it('waits for a few seconds of rate before quoting a time', () => {
    const tracker = new WebLLMLoadTracker(1000)
    tracker.update(fetching(0), 0)

    expect(tracker.update(fetching(0.01), 2000).secondsLeft).toBeUndefined()
    // 100 MB in 10 s: 900 MB left at 10 MB/s
    expect(tracker.update(fetching(0.1), 10_000).secondsLeft).toBeCloseTo(90)
  })

  it('follows the recent rate rather than the average', () => {
    const tracker = new WebLLMLoadTracker(1000)
    tracker.update(fetching(0), 0)
    tracker.update(fetching(0.3), 10_000)
    // The connection slows to 1 MB/s
    let at = 10_000
    let progress = 0.3
    for (let i = 0; i < 6; i++) {
      at += 10_000
      progress += 0.01
      tracker.update(fetching(progress), at)
    }

    expect(tracker.update(fetching(progress), at).secondsLeft).toBeCloseTo(640, -1)
  })

  it('does not count the burst through cached shards as a rate', () => {
    // 400 MB were already cached; WebLLM reports them in the first instant
    const tracker = new WebLLMLoadTracker(1000, 400)
    tracker.update(fetching(0.2), 0)
    tracker.update(fetching(0.4), 50)

    // Then 10 MB/s of real download
    expect(tracker.update(fetching(0.5), 10_050).secondsLeft).toBeCloseTo(50)
    expect(tracker.update(fetching(0.5), 10_050).resumedMb).toBe(400)
  })
})

describe('WebLLMDownloadReport', () => {
  const props = { model: MODEL, sizeMb: 2390.4, resumedMb: 0 }

  function clock() {
    let now = 0
    return { now: () => now, advance: (ms: number) => (now += ms) }
  }

  it('reports the start, then the download and total durations at the finish', () => {
    const time = clock()
    const report = new WebLLMDownloadReport(props, time.now)
    expect(analytics.track).toHaveBeenCalledWith('webllm_download_started', {
      model: MODEL,
      sizeMb: 2390,
      resumedMb: 0,
    })

    time.advance(300_000)
    report.progress({ loaded: 0.1, total: 1, phase: 'gpu' })
    time.advance(20_000)
    report.finish('loaded')

    expect(analytics.track).toHaveBeenLastCalledWith('webllm_download_finished', {
      model: MODEL,
      sizeMb: 2390,
      resumedMb: 0,
      outcome: 'loaded',
      downloadSeconds: 300,
      durationSeconds: 320,
    })
  })

  it('reports a page closed mid-download as abandoned, with how far it got', () => {
    const time = clock()
    const report = new WebLLMDownloadReport({ ...props, resumedMb: 500 }, time.now)
    report.progress({ loaded: 0.5, total: 1, phase: 'download', loadedMb: 1195 })
    time.advance(90_000)

    window.dispatchEvent(new Event('pagehide'))

    expect(analytics.track).toHaveBeenLastCalledWith('webllm_download_abandoned', {
      model: MODEL,
      sizeMb: 2390,
      resumedMb: 500,
      downloadedMb: 1195,
      percent: 50,
      phase: 'download',
      durationSeconds: 90,
    })
    // One ending only
    report.finish('loaded')
    expect(analytics.track).toHaveBeenCalledTimes(2)
  })

  it('stops listening for the page closing once the load ends', () => {
    const report = new WebLLMDownloadReport(props)
    report.finish('failed')

    window.dispatchEvent(new Event('pagehide'))

    expect(analytics.track).toHaveBeenCalledTimes(2)
    expect(analytics.track).toHaveBeenLastCalledWith(
      'webllm_download_finished',
      expect.objectContaining({ outcome: 'failed', downloadSeconds: undefined })
    )
  })
})
