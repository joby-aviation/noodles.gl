import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import agentPrompt from '../../../../website/static/agent-prompt.txt?raw'
import claudeCodePrompt from '../../../../website/static/claude-code-prompt.txt?raw'
import { analytics } from '../../utils/analytics'
import { useAgentModelStore } from '../agent/model-store'
import { buildAgentPrompt } from './agent-prompts'
import { AssistantOnboarding } from './assistant-onboarding'

vi.mock('../../utils/analytics', () => ({
  analytics: { track: vi.fn() },
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.mocked(analytics.track).mockClear()
})

function renderOnboarding(blockedUrl: string | null = null, webgpuReady = false, request?: string) {
  const retryPopup = vi.fn()
  const view = render(
    <AssistantOnboarding
      connect={{
        status: blockedUrl ? 'connecting' : 'idle',
        error: null,
        blockedUrl,
        connect: vi.fn(),
        retryPopup,
      }}
      webgpuReady={webgpuReady}
      openProviderSettings={vi.fn()}
      onClose={vi.fn()}
      request={request}
    />
  )
  return { ...view, retryPopup }
}

function renderBlocked() {
  return renderOnboarding('https://openrouter.ai/auth?code_challenge=abc')
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(writeText) } })
  return navigator.clipboard.writeText as ReturnType<typeof vi.fn>
}

describe('AssistantOnboarding with a blocked popup', () => {
  it('retries the popup from the click', () => {
    const { retryPopup } = renderBlocked()

    fireEvent.click(screen.getByRole('button', { name: 'Open it again' }))

    expect(retryPopup).toHaveBeenCalledOnce()
  })

  it('does not offer a link, whose tab could not finish the sign-in', () => {
    const { container } = renderBlocked()

    expect(container.querySelector('a[href*="openrouter.ai/auth"]')).toBeNull()
  })
})

describe('AssistantOnboarding coding agent prompts', () => {
  it('copies the shared quick start prompt and tracks the copy', async () => {
    const writeText = stubClipboard(() => Promise.resolve())
    renderOnboarding()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }))
    })

    expect(writeText).toHaveBeenCalledWith(claudeCodePrompt)
    expect(claudeCodePrompt).toContain('noodles-live')
    expect(screen.getByRole('status').textContent).toBe('Copied. Paste it into Claude Code')
    expect(analytics.track).toHaveBeenCalledWith('agent_prompt_copied', {
      agent: 'claude_code',
      source: 'assistant_onboarding',
      withRequest: false,
    })
  })

  it('copies the prompt for other agents', async () => {
    const writeText = stubClipboard(() => Promise.resolve())
    renderOnboarding()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'other agents' }))
    })

    expect(writeText).toHaveBeenCalledWith(agentPrompt)
    expect(agentPrompt).toContain('codex mcp add webmcp')
    expect(screen.getByRole('status').textContent).toBe('Copied. Paste it into your agent')
    expect(analytics.track).toHaveBeenCalledWith('agent_prompt_copied', {
      agent: 'other',
      source: 'assistant_onboarding',
      withRequest: false,
    })
  })

  it('links to the prompt when the browser blocks the copy', async () => {
    stubClipboard(() => Promise.reject(new DOMException('denied', 'NotAllowedError')))
    const { container } = renderOnboarding()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }))
    })

    expect(container.querySelector('a[href$="/claude-code-prompt.txt"]')).toBeTruthy()
    expect(analytics.track).not.toHaveBeenCalled()
  })
})

describe('AssistantOnboarding local model card', () => {
  afterEach(() => {
    useAgentModelStore.getState().setModel('webllm', undefined)
  })

  it('is hidden without WebGPU', () => {
    renderOnboarding(null, false)

    expect(screen.queryByText('Local model')).toBeNull()
  })

  it('picks the model from the panel instead of opening Settings', () => {
    renderOnboarding(null, true)

    fireEvent.click(screen.getByRole('button', { name: /^Fast/ }))

    expect(useAgentModelStore.getState().models.webllm).toBe('Qwen3.5-2B-q4f16_1-MLC')
    expect(analytics.track).toHaveBeenCalledWith('webllm_model_selected', {
      model: 'Qwen3.5-2B-q4f16_1-MLC',
      source: 'assistant_onboarding',
      cached: 'none',
    })
  })

  it('names the download size and a time on each choice', () => {
    renderOnboarding(null, true)

    const quality = screen.getByRole('button', { name: /^Quality/ }).textContent
    expect(quality).toContain('2.4 GB')
    // 2.39 GB at 50 Mbps
    expect(quality).toContain('about 6 min at 50 Mbps')
    expect(screen.getByRole('button', { name: /^Fast/ }).textContent).toContain('1.1 GB')
  })

  it('says which models this browser already has, in whole or in part', async () => {
    // The 4B is half there after an interrupted download, the 2B complete
    stubModelCache({
      'Qwen3.5-4B-q4f16_1-MLC': { shards: 10, cached: 5 },
      'Qwen3.5-2B-q4f16_1-MLC': { shards: 4, cached: 4 },
    })
    renderOnboarding(null, true)
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(screen.getByRole('button', { name: /^Quality/ }).textContent).toContain(
      '1.2 GB saved, resumes'
    )
    expect(screen.getByRole('button', { name: /^Fast/ }).textContent).toContain('Downloaded')

    fireEvent.click(screen.getByRole('button', { name: /^Quality/ }))
    expect(analytics.track).toHaveBeenCalledWith('webllm_model_selected', {
      model: 'Qwen3.5-4B-q4f16_1-MLC',
      source: 'assistant_onboarding',
      cached: 'partial',
    })
  })
})

// WebLLM's Cache API layout: a manifest per model and one entry per shard, each
// shard here 239 MB
function stubModelCache(models: Record<string, { shards: number; cached: number }>) {
  const urls: string[] = []
  const manifests = new Map<string, string>()
  for (const [id, { shards, cached }] of Object.entries(models)) {
    const base = `https://huggingface.co/mlc-ai/${id}/resolve/main/`
    const records = Array.from({ length: shards }, (_, i) => ({
      dataPath: `params_shard_${i}.bin`,
      nbytes: 239_000_000,
    }))
    manifests.set(`${base}tensor-cache.json`, JSON.stringify({ records }))
    urls.push(`${base}tensor-cache.json`, ...records.slice(0, cached).map(r => base + r.dataPath))
  }
  vi.stubGlobal('caches', {
    has: async (name: string) => name === 'webllm/model',
    open: async () => ({
      keys: async () => urls.map(url => new Request(url)),
      match: async (url: string) => new Response(manifests.get(url) ?? ''),
    }),
  })
}

describe('AssistantOnboarding with a request from the quick start', () => {
  const question = 'Show taxi pickups as a heatmap'

  it('copies a prompt that carries the question', async () => {
    const writeText = stubClipboard(() => Promise.resolve())
    renderOnboarding(null, false, question)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }))
    })

    expect(writeText).toHaveBeenCalledWith(buildAgentPrompt('claude_code', question))
    expect(writeText.mock.calls[0][0]).toContain(`> ${question}`)
    expect(analytics.track).toHaveBeenCalledWith('agent_prompt_copied', {
      agent: 'claude_code',
      source: 'assistant_onboarding',
      withRequest: true,
    })
  })

  it('shows the prompt itself when the browser blocks the copy', async () => {
    stubClipboard(() => Promise.reject(new DOMException('denied', 'NotAllowedError')))
    const { container } = renderOnboarding(null, false, question)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'other agents' }))
    })

    const textarea = screen.getByRole('textbox', {
      name: 'Coding agent prompt',
    }) as HTMLTextAreaElement
    expect(textarea.value).toBe(buildAgentPrompt('other', question))
    // The published prompt would drop the question
    expect(container.querySelector('a[href$="/agent-prompt.txt"]')).toBeNull()
  })
})
