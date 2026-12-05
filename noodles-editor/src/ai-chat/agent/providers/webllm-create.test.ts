import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The engine factory is the one thing createWebLLMProvider hands the window to,
// so it is mocked to record what it was asked for
const engineStub = () => ({
  unload: async () => {},
  interruptGenerate: () => {},
  chat: { completions: { create: async () => [] } },
})
const createEngine = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => engineStub()))
vi.mock('@mlc-ai/web-llm', () => ({ CreateWebWorkerMLCEngine: createEngine }))
vi.mock('../../../utils/analytics', () => ({ analytics: { track: vi.fn() } }))
// Nothing cached unless a test says otherwise; the real cache is the test browser's
vi.mock('./webllm-download', async importOriginal => ({
  ...(await importOriginal<typeof import('./webllm-download')>()),
  cachedDownload: vi.fn(async () => null),
}))

import { analytics } from '../../../utils/analytics'
import { createWebLLMProvider, DEFAULT_WEBLLM_MODEL } from './webllm'
import { cachedDownload } from './webllm-download'

describe('createWebLLMProvider', () => {
  const realGpu = Object.getOwnPropertyDescriptor(navigator, 'gpu')

  beforeEach(() => {
    createEngine.mockClear()
    vi.mocked(analytics.track).mockClear()
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: async () => ({}) },
    })
    vi.stubGlobal(
      'Worker',
      class {
        terminate() {}
      }
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (realGpu) Object.defineProperty(navigator, 'gpu', realGpu)
    else delete (navigator as { gpu?: unknown }).gpu
  })

  it('loads the prebuilt config untouched by default', async () => {
    const provider = await createWebLLMProvider({})

    expect(provider.contextWindow).toBe(4096)
    expect(createEngine).toHaveBeenCalledWith(
      expect.anything(),
      DEFAULT_WEBLLM_MODEL,
      expect.anything(),
      undefined
    )
  })

  it('reports the download in megabytes, then the GPU copy as its own phase', async () => {
    createEngine.mockImplementationOnce(async (...args: unknown[]) => {
      const config = args[2] as { initProgressCallback: (report: unknown) => void }
      config.initProgressCallback({ progress: 0.5, text: 'Fetching param cache[20/40]: ...' })
      config.initProgressCallback({ progress: 0.1, text: 'Loading model from cache[4/40]: ...' })
      return engineStub()
    })
    const onDownloadProgress = vi.fn()

    await createWebLLMProvider({ onDownloadProgress })

    expect(onDownloadProgress).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ phase: 'download', loadedMb: 1195, totalMb: 2390 })
    )
    expect(onDownloadProgress).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ phase: 'gpu', loaded: 0.1 })
    )
  })

  it('reports the download starting and finishing', async () => {
    await createWebLLMProvider({})

    expect(analytics.track).toHaveBeenCalledWith('webllm_download_started', {
      model: DEFAULT_WEBLLM_MODEL,
      sizeMb: 2390,
      resumedMb: 0,
    })
    expect(analytics.track).toHaveBeenLastCalledWith(
      'webllm_download_finished',
      expect.objectContaining({ model: DEFAULT_WEBLLM_MODEL, outcome: 'loaded' })
    )
  })

  it('reports a failed load as a finished download that failed', async () => {
    createEngine.mockRejectedValueOnce(new Error('out of GPU memory'))

    await expect(createWebLLMProvider({})).rejects.toThrow('out of GPU memory')
    expect(analytics.track).toHaveBeenLastCalledWith(
      'webllm_download_finished',
      expect.objectContaining({ outcome: 'failed' })
    )
  })

  it('reports no download when the worker cannot start', async () => {
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new DOMException('Refused by the content security policy', 'SecurityError')
        }
      }
    )

    await expect(createWebLLMProvider({})).rejects.toThrow('content security policy')
    window.dispatchEvent(new Event('pagehide'))
    expect(analytics.track).not.toHaveBeenCalled()
  })

  it('reports nothing for a model the browser already has', async () => {
    vi.mocked(cachedDownload).mockResolvedValueOnce({ cachedMb: 2390, totalMb: 2390 })

    await createWebLLMProvider({})

    expect(analytics.track).not.toHaveBeenCalled()
  })

  it('asks the engine for the window it reports', async () => {
    // A provider that budgets for 16k on an engine left at 4k overflows on the
    // first long turn, so the two have to come from the same number
    const provider = await createWebLLMProvider({ contextWindow: 16_384 })

    expect(provider.contextWindow).toBe(16_384)
    expect(createEngine).toHaveBeenCalledWith(
      expect.anything(),
      DEFAULT_WEBLLM_MODEL,
      expect.anything(),
      { context_window_size: 16_384 }
    )
  })
})
