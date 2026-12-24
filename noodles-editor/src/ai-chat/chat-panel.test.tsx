import type { EditorDoc } from '@noodles.gl/planner'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ReactFlowProvider } from '@xyflow/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setParam } from '../editor/doc-ops'
import { docStore } from '../editor/doc-store'
import { getKeysStore } from '../noodles/keys-store'
import { AUTH_MESSAGE_TYPE } from '../noodles/openrouter-oauth'
import { analytics } from '../utils/analytics'
import { AcpSession } from './agent/acp/session'
import { useAgentModelStore } from './agent/model-store'
import { DEFAULT_ANTHROPIC_MODEL } from './agent/providers/anthropic'
import { DEFAULT_OPENROUTER_MODEL, resetOpenRouterCatalogue } from './agent/providers/openrouter'
import { WEBLLM_MODELS } from './agent/providers/webllm'
import { AgentSession } from './agent/session'
import type { AgentProvider } from './agent/types'
import { ChatPanel } from './chat-panel'
import type { ContextLoader } from './context-loader'
import { globalContextManager } from './global-context-manager'
import type { ClaudeResponse } from './types'

// The session is built for real; only the provider behind it is a stand-in. The
// picker only shows once a session has started, and starting a real local model
// means a download
const createProvider = vi.hoisted(() =>
  vi.fn(
    async (): Promise<AgentProvider> => ({
      id: 'anthropic',
      model: 'test-model',
      supportsNativeTools: true,
      supportsImages: true,
      contextWindow: 200_000,
      async *stream() {},
    })
  )
)
vi.mock('./agent/provider-factory', async importOriginal => ({
  ...(await importOriginal<typeof import('./agent/provider-factory')>()),
  createProvider,
}))

// Report a WebGPU adapter so the local model can be ready
vi.mock('./agent/providers/webllm', async importOriginal => ({
  ...(await importOriginal<typeof import('./agent/providers/webllm')>()),
  webgpuAvailable: async () => true,
}))

const FREE_MODEL = 'z-ai/glm-4.5-air:free'

function catalogueResponse(): Response {
  const data = [
    {
      id: FREE_MODEL,
      name: 'GLM 4.5 Air (free)',
      context_length: 131072,
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: ['tools'],
    },
  ]
  return new Response(JSON.stringify({ data }), {
    headers: { 'Content-Type': 'application/json' },
  })
}

// Holds the catalogue request open until the test lets it through
function stubSlowCatalogue() {
  let release: () => void = () => {}
  const arrived = new Promise<void>(resolve => {
    release = resolve
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('https://openrouter.ai/api/v1/models')) {
        await arrived
        return catalogueResponse()
      }
      return new Response('', { status: 404 })
    })
  )
  return release
}

function postKeyFromPopup() {
  window.dispatchEvent(
    new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: AUTH_MESSAGE_TYPE, key: 'sk-or-v1-test' },
    })
  )
}

const storedOpenRouterModel = () => useAgentModelStore.getState().models.openrouter

beforeEach(() => {
  resetOpenRouterCatalogue()
  useAgentModelStore.getState().setModel('openrouter', undefined)
  // The session build is not under test, and the docs load it waits on is slow
  vi.spyOn(globalContextManager, 'waitForReady').mockReturnValue(new Promise(() => {}))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetOpenRouterCatalogue()
  useAgentModelStore.getState().setModel('openrouter', undefined)
  useAgentModelStore.getState().setModel('webllm', undefined)
  getKeysStore().clearBrowserKey('openrouter')
  getKeysStore().clearBrowserKey('anthropic')
  createProvider.mockClear()
  getKeysStore().setProviderPreference('automatic')
})

describe('ChatPanel after connecting OpenRouter', () => {
  it('waits for the free-model catalogue before storing a model', async () => {
    const releaseCatalogue = stubSlowCatalogue()
    render(
      <ReactFlowProvider>
        <ChatPanel onClose={() => {}} isVisible={false} />
      </ReactFlowProvider>
    )

    // OAuth finishes while the catalogue request is still in flight
    act(() => postKeyFromPopup())
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(getKeysStore().getKey('openrouter')).toBe('sk-or-v1-test')
    expect(storedOpenRouterModel()).toBeUndefined()

    await act(async () => releaseCatalogue())
    await vi.waitFor(() => expect(storedOpenRouterModel()).toBe(FREE_MODEL))
    expect(storedOpenRouterModel()).not.toBe(DEFAULT_OPENROUTER_MODEL)
  })
})

describe('ChatPanel graph-edit proposals', () => {
  const start: EditorDoc = {
    version: 1,
    name: 'p',
    nodes: [{ id: 'n1', op: 'number', name: 'number', x: 0, y: 0, params: { value: 1 } }],
    edges: [],
  }
  const value = () => docStore().get().doc.nodes[0]?.params.value
  const reply: ClaudeResponse = { message: 'I set the value to 2.', toolCalls: [] }

  // A run whose tool calls set the number to 2 as they go, as apply_modifications does
  const runEdits = () => {
    docStore().edit(d => setParam(d, 'n1', 'value', 2))
    return reply
  }

  beforeEach(() => {
    docStore().load(structuredClone(start))
    getKeysStore().setBrowserKey('anthropic', 'sk-ant-test')
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    getKeysStore().clearBrowserKey('anthropic')
  })

  const panel = () => (
    <ReactFlowProvider>
      <ChatPanel onClose={() => {}} isVisible />
    </ReactFlowProvider>
  )

  async function renderReadyPanel() {
    const view = render(panel())
    await vi.waitFor(() => expect(screen.getByPlaceholderText('Ask for help...')).toBeTruthy())
    return view
  }

  // A reply the test hands back when it chooses, standing in for a run in flight
  function deferSend() {
    let finish: () => void = () => {}
    vi.spyOn(AgentSession.prototype, 'send').mockImplementation(
      () => new Promise(resolve => (finish = () => resolve(runEdits())))
    )
    return () => act(async () => finish())
  }

  async function send(text: string) {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    })
  }

  it("shows a run's edits for review and blocks sending until they are decided", async () => {
    const sendSpy = vi
      .spyOn(AgentSession.prototype, 'send')
      .mockImplementation(async () => runEdits())
    await renderReadyPanel()

    await send('Set number to 2')
    await vi.waitFor(() => expect(screen.getByLabelText('Proposed graph update')).toBeTruthy())
    expect(screen.getByText('Set value = 2 on number')).toBeTruthy()
    // The map shows the change while it waits
    expect(value()).toBe(2)

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(textarea.disabled).toBe(true)
    expect(textarea.placeholder).toBe('Accept or reject the graph update to continue')
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)

    // Enter goes through the same handler as the button, and must be refused too
    fireEvent.change(textarea, { target: { value: 'And make it 3' } })
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter' })
    })
    expect(sendSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
    expect(screen.getByText('Proposal rejected. Its changes were undone.')).toBeTruthy()
    expect(value()).toBe(1)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false)

    await send('And make it 3')
    expect(sendSpy).toHaveBeenCalledTimes(2)
  })

  it('keeps an accepted run as one undo step', async () => {
    vi.spyOn(AgentSession.prototype, 'send').mockImplementation(async () => {
      docStore().edit(d => setParam(d, 'n1', 'value', 2))
      docStore().edit(d => setParam(d, 'n1', 'value', 5))
      return reply
    })
    await renderReadyPanel()

    await send('Set number to 5')
    await vi.waitFor(() => expect(screen.getByText('Set value = 5 on number')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))

    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false)
    expect(value()).toBe(5)
    docStore().undo()
    expect(value()).toBe(1)
  })

  it('shows no proposal for a run that changed nothing', async () => {
    vi.spyOn(AgentSession.prototype, 'send').mockResolvedValue(reply)
    await renderReadyPanel()
    await send('What is this?')
    await vi.waitFor(() => expect(screen.getByText('I set the value to 2.')).toBeTruthy())
    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
  })

  it('says what a run changed when the model wrote no reply', async () => {
    vi.spyOn(AgentSession.prototype, 'send').mockImplementation(async () => {
      docStore().edit(d => setParam(d, 'n1', 'value', 2))
      return { message: '', toolCalls: [] }
    })
    await renderReadyPanel()
    await send('Set number to 2')
    await vi.waitFor(() => expect(screen.getByLabelText('Proposed graph update')).toBeTruthy())
    expect(document.body.textContent).toContain('I updated number.')
    expect(document.body.textContent).not.toContain('(stopped)')
  })

  it('drops a pending proposal when another project is opened', async () => {
    vi.spyOn(AgentSession.prototype, 'send').mockImplementation(async () => runEdits())
    await renderReadyPanel()

    await send('Set number to 2')
    await vi.waitFor(() => expect(screen.getByLabelText('Proposed graph update')).toBeTruthy())

    act(() => docStore().load({ ...structuredClone(start), name: 'other' }))

    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
    expect(
      screen.getByText('Another project was opened, so the proposed graph update was dropped.')
    ).toBeTruthy()
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false)
  })

  it('drops the proposal of a run that finishes after another project is opened', async () => {
    const finish = deferSend()
    await renderReadyPanel()

    await send('Set number to 2')
    act(() => docStore().load({ ...structuredClone(start), name: 'other' }))
    await finish()

    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
    expect(screen.queryByText('I set the value to 2.')).toBeNull()
  })

  it('keeps the reply and proposal of a run out of a conversation started after it', async () => {
    const finish = deferSend()
    await renderReadyPanel()

    await send('Set number to 2')
    fireEvent.click(screen.getByTitle('Start New Conversation'))
    await finish()

    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
    expect(screen.queryByText('I set the value to 2.')).toBeNull()
    expect(screen.queryByText('Set number to 2')).toBeNull()
  })

  it('undoes what a reply still running has done when a new conversation starts', async () => {
    let finish: () => void = () => {}
    vi.spyOn(AgentSession.prototype, 'send').mockImplementation(() => {
      // The run edits as it goes, then is still busy when the user moves on
      docStore().edit(d => setParam(d, 'n1', 'value', 2))
      return new Promise(resolve => (finish = () => resolve(reply)))
    })
    await renderReadyPanel()

    await send('Set number to 2')
    expect(value()).toBe(2)
    fireEvent.click(screen.getByTitle('Start New Conversation'))
    expect(value()).toBe(1)

    await act(async () => finish())
    expect(value()).toBe(1)
    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
  })

  it('undoes a pending proposal when a new conversation starts', async () => {
    vi.spyOn(AgentSession.prototype, 'send').mockImplementation(async () => runEdits())
    await renderReadyPanel()

    await send('Set number to 2')
    await vi.waitFor(() => expect(screen.getByLabelText('Proposed graph update')).toBeTruthy())

    fireEvent.click(screen.getByTitle('Start New Conversation'))

    expect(screen.queryByLabelText('Proposed graph update')).toBeNull()
    expect(value()).toBe(1)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false)
  })
})

describe('ChatPanel turn lifecycle', () => {
  const reply: ClaudeResponse = { message: 'Done.', toolCalls: [] }

  beforeEach(() => {
    getKeysStore().setBrowserKey('anthropic', 'sk-ant-test')
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // A run that streams when the test says and, like a slow provider, keeps going
  // after it is aborted until the test finishes it
  function slowRun() {
    const runs: {
      onEvent: (event: { type: 'text_delta'; text: string }) => void
      finish: (response: ClaudeResponse) => void
    }[] = []
    const sendSpy = vi.spyOn(AgentSession.prototype, 'send').mockImplementation(
      params =>
        new Promise(resolve => {
          runs.push({
            onEvent: event => params.onEvent?.(event),
            finish: resolve,
          })
        })
    )
    return { runs, sendSpy }
  }

  async function renderReadyPanel() {
    render(
      <ReactFlowProvider>
        <ChatPanel onClose={() => {}} isVisible />
      </ReactFlowProvider>
    )
    await vi.waitFor(() => expect(screen.getByPlaceholderText('Ask for help...')).toBeTruthy())
  }

  async function send(text: string) {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    })
  }

  it('refuses a second send while a reply is in flight', async () => {
    const { sendSpy } = slowRun()
    await renderReadyPanel()

    await send('First')
    // The disabled textarea is what stops a user; the handler must refuse too,
    // since Enter and the button both reach it
    const textarea = screen.getByRole('textbox')
    fireEvent.change(textarea, { target: { value: 'Second' } })
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter' })
    })

    expect(sendSpy).toHaveBeenCalledTimes(1)
  })

  it('leaves a new conversation idle while the old reply is still stopping', async () => {
    const { runs, sendSpy } = slowRun()
    await renderReadyPanel()

    await send('Set /number to 2')
    act(() => runs[0].onEvent({ type: 'text_delta', text: 'Working on the old one' }))
    expect(screen.getByText('Working on the old one')).toBeTruthy()

    fireEvent.click(screen.getByTitle('Start New Conversation'))
    act(() => runs[0].onEvent({ type: 'text_delta', text: ' and still going' }))

    // Nothing of the old run shows in the new conversation, and nothing reads
    // as a reply in progress
    expect(screen.queryByText(/Working on the old one/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false)

    // The provider is still busy with the old run, so a send waits for it
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New question' } })
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)

    await act(async () => runs[0].finish(reply))
    expect(screen.queryByText('Done.')).toBeNull()
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('New question')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    })
    expect(sendSpy).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
  })

  it('does not let an old run that settles late end the reply after it', async () => {
    const { runs } = slowRun()
    await renderReadyPanel()

    await send('Old question')
    fireEvent.click(screen.getByTitle('Start New Conversation'))
    await act(async () => runs[0].finish(reply))
    await send('New question')
    act(() => runs[1].onEvent({ type: 'text_delta', text: 'New reply so far' }))

    expect(screen.getByText('New reply so far')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()

    await act(async () => runs[1].finish(reply))
    expect(screen.getByText('Done.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  })

  it('leaves the panel idle when another project is opened mid-reply', async () => {
    const { runs } = slowRun()
    await renderReadyPanel()

    await send('Set /number to 2')
    act(() => runs[0].onEvent({ type: 'text_delta', text: 'Planning against the old graph' }))
    act(() => docStore().load({ ...docStore().get().doc, name: 'other' }))

    expect(screen.queryByText('Planning against the old graph')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  })
})

describe('ChatPanel ACP turns', () => {
  type ConnectOptions = Parameters<typeof AcpSession.connect>[0]
  type PermissionAnswer = Promise<string | null>

  beforeEach(() => {
    getKeysStore().setAcpBridgeUrl('ws://localhost:7777/acp')
    getKeysStore().setProviderPreference('acp')
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    getKeysStore().setAcpBridgeUrl(undefined)
  })

  // Stands in for the bridge: each connect hands back a session whose sends the
  // test drives through the options the panel passed in
  function fakeAgent() {
    const connections: ConnectOptions[] = []
    const sends: {
      signal: AbortSignal
      finish: (response: ClaudeResponse) => void
      fail: (error: Error) => void
    }[] = []
    vi.spyOn(AcpSession, 'connect').mockImplementation(async options => {
      connections.push(options)
      return {
        agentName: 'Fake agent',
        models: [],
        currentModel: undefined,
        supportsImages: false,
        send: (params: { signal?: AbortSignal }) =>
          new Promise<ClaudeResponse>((finish, fail) => {
            sends.push({ signal: params.signal as AbortSignal, finish, fail })
          }),
        reset() {},
        dispose() {},
      } as unknown as AcpSession
    })
    return { connections, sends }
  }

  async function renderAcpPanel() {
    render(
      <ReactFlowProvider>
        <ChatPanel onClose={() => {}} isVisible />
      </ReactFlowProvider>
    )
    await vi.waitFor(() => expect(screen.getByPlaceholderText('Ask for help...')).toBeTruthy())
  }

  async function send(text: string) {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    })
  }

  it('shows a permission request during the turn and drops it with the turn', async () => {
    const { connections, sends } = fakeAgent()
    await renderAcpPanel()
    await send('Delete the layer')

    let answer: PermissionAnswer = Promise.resolve('unset')
    act(() => {
      answer = connections[0].onPermissionRequest(
        {
          title: 'Run rm -rf build',
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        } as never,
        sends[0].signal
      )
    })
    expect(screen.getByLabelText('Permission request')).toBeTruthy()

    fireEvent.click(screen.getByTitle('Start New Conversation'))
    expect(screen.queryByLabelText('Permission request')).toBeNull()
    await expect(answer).resolves.toBeNull()
  })

  it('refuses a permission request when no turn of this conversation is running', async () => {
    const { connections, sends } = fakeAgent()
    await renderAcpPanel()
    await send('Delete the layer')
    const oldSignal = sends[0].signal
    fireEvent.click(screen.getByTitle('Start New Conversation'))

    // The old turn is still winding down and asks anyway; the new conversation
    // never asked for it
    let answer: PermissionAnswer = Promise.resolve('unset')
    act(() => {
      answer = connections[0].onPermissionRequest(
        {
          title: 'Run rm -rf build',
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        } as never,
        new AbortController().signal
      )
    })

    expect(oldSignal.aborted).toBe(true)
    expect(screen.queryByLabelText('Permission request')).toBeNull()
    await expect(answer).resolves.toBeNull()
  })

  it('is ready to send again after the bridge drops mid-turn and Retry reconnects', async () => {
    const { connections, sends } = fakeAgent()
    await renderAcpPanel()
    await send('Delete the layer')

    // What AcpConnection does on a close: rejects the prompt, then reports it
    act(() => {
      sends[0].fail(new Error('The bridge closed the connection'))
      connections[0].onDisconnect('The bridge closed the connection')
    })
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await vi.waitFor(() => expect(screen.getByPlaceholderText('Ask for help...')).toBeTruthy())

    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(screen.getByText('Error: The bridge closed the connection')).toBeTruthy()
    await send('Try again')
    expect(sends).toHaveLength(2)
  })
})

describe('ChatPanel model picker', () => {
  it('switches to a local model that is already set up instead of opening Settings', async () => {
    // Anthropic wins 'automatic', so the local model is a switch away from it
    getKeysStore().setBrowserKey('anthropic', 'sk-ant-test')
    useAgentModelStore.getState().setModel('webllm', WEBLLM_MODELS[0].id)
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
    window.location.hash = ''
    render(
      <ReactFlowProvider>
        <ChatPanel onClose={() => {}} isVisible />
      </ReactFlowProvider>
    )
    // Let the WebGPU check and the session start settle
    await act(() => vi.advanceTimersByTimeAsync(0))
    const picker = screen.getByTitle('Which API the assistant talks to') as HTMLSelectElement
    expect(picker.value).toBe('anthropic')
    expect(createProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: 'anthropic' })
    )

    fireEvent.change(picker, { target: { value: 'webllm' } })
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(getKeysStore().getProviderPreference()).toBe('webllm')
    expect(window.location.hash).toBe('')
    expect(createProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: 'webllm' })
    )
  })
})

describe('ChatPanel load reports', () => {
  it('names the attempted default model when a load fails', async () => {
    getKeysStore().setBrowserKey('anthropic', 'sk-ant-test')
    useAgentModelStore.getState().setModel('anthropic', undefined)
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
    createProvider.mockRejectedValueOnce(new Error('load failed'))
    const track = vi.spyOn(analytics, 'track')
    render(
      <ReactFlowProvider>
        <ChatPanel onClose={() => {}} isVisible />
      </ReactFlowProvider>
    )
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(track).toHaveBeenCalledWith('ai_provider_load', {
      provider: 'anthropic',
      model: DEFAULT_ANTHROPIC_MODEL,
      outcome: 'failed',
    })
    track.mockRestore()
  })
})

describe('ChatPanel onboarding with a quick start request', () => {
  const REQUEST = 'Map the bike stations in this file'

  beforeEach(() => {
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).startsWith('https://openrouter.ai/api/v1/models')
          ? catalogueResponse()
          : new Response('', { status: 404 })
      )
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function renderOnboarding({
    onClose = () => {},
    // null for none: an undefined here would take the default
    request = REQUEST as string | null,
  } = {}) {
    return render(
      <ReactFlowProvider>
        <ChatPanel onClose={onClose} isVisible initialMessage={request ?? undefined} />
      </ReactFlowProvider>
    )
  }

  it('shows the request above the onboarding', async () => {
    renderOnboarding()
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(screen.getByText('Connect an AI provider')).toBeTruthy()
    const request = screen.getByRole('region', { name: 'Your request' })
    expect(request.textContent).toContain(REQUEST)
    expect(request.textContent).toContain('it will be sent')
  })

  it('leaves out the request block when there is none', async () => {
    renderOnboarding({ request: null })
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(screen.getByText('Connect an AI provider')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Your request' })).toBeNull()
  })

  it('sends the request once OpenRouter connects', async () => {
    const sendSpy = vi
      .spyOn(AgentSession.prototype, 'send')
      .mockResolvedValue({ message: 'On it.', toolCalls: [] })
    renderOnboarding()
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(screen.getByRole('region', { name: 'Your request' })).toBeTruthy()

    act(() => postKeyFromPopup())

    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledOnce())
    expect(sendSpy.mock.calls[0][0].message).toBe(REQUEST)
    expect(screen.queryByText('Connect an AI provider')).toBeNull()
  })

  it('sends the request once a local model is chosen', async () => {
    const sendSpy = vi
      .spyOn(AgentSession.prototype, 'send')
      .mockResolvedValue({ message: 'On it.', toolCalls: [] })
    renderOnboarding()
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(screen.getByRole('region', { name: 'Your request' })).toBeTruthy()

    // What picking a model in Settings does
    act(() => useAgentModelStore.getState().setModel('webllm', WEBLLM_MODELS[0].id))

    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledOnce())
    expect(sendSpy.mock.calls[0][0].message).toBe(REQUEST)
  })

  it('reports when onboarding is shown and when it is closed', async () => {
    const track = vi.spyOn(analytics, 'track')
    const onClose = vi.fn()
    renderOnboarding({ onClose })
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(track.mock.calls.filter(([event]) => event === 'assistant_onboarding_shown')).toEqual([
      ['assistant_onboarding_shown', { hasPendingRequest: true }],
    ])

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    expect(track).toHaveBeenCalledWith('assistant_onboarding_closed', { hasPendingRequest: true })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  // Connected, the user reworks the quick start request, then disconnects
  // A quick start request sends as soon as a provider is up, so the draft left
  // in the box at a disconnect is one the user typed
  async function editThenDisconnect(draft: string) {
    getKeysStore().setBrowserKey('openrouter', 'sk-or-v1-test')
    renderOnboarding({ request: null })
    await vi.waitFor(() => expect(screen.getByRole('textbox')).toBeTruthy())
    fireEvent.change(screen.getByRole('textbox'), { target: { value: draft } })
    act(() => getKeysStore().clearBrowserKey('openrouter'))
    await vi.waitFor(() => expect(screen.getByText('Connect an AI provider')).toBeTruthy())
  }

  it('previews the draft left in the box after a disconnect', async () => {
    const track = vi.spyOn(analytics, 'track')
    await editThenDisconnect('Map only the stations in Brooklyn')

    const request = screen.getByRole('region', { name: 'Your request' })
    expect(request.textContent).toContain('Map only the stations in Brooklyn')
    expect(track).toHaveBeenLastCalledWith('assistant_onboarding_shown', {
      hasPendingRequest: true,
    })
  })

  it('leaves out the request block after a disconnect when the draft was cleared', async () => {
    const track = vi.spyOn(analytics, 'track')
    await editThenDisconnect('')

    expect(screen.queryByRole('region', { name: 'Your request' })).toBeNull()
    expect(track).toHaveBeenLastCalledWith('assistant_onboarding_shown', {
      hasPendingRequest: false,
    })
  })

  it('reports a shown onboarding with no request', async () => {
    const track = vi.spyOn(analytics, 'track')
    renderOnboarding({ request: null })
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(track).toHaveBeenCalledWith('assistant_onboarding_shown', { hasPendingRequest: false })
  })
})

describe('ChatPanel onboarding coding agent prompts', () => {
  beforeEach(() => {
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('copies a prompt carrying the draft as it stands, edits included', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 }))
    )
    render(
      <ReactFlowProvider>
        <ChatPanel onClose={() => {}} isVisible initialMessage="Map the bike stations" />
      </ReactFlowProvider>
    )
    await act(() => vi.advanceTimersByTimeAsync(0))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }))
    })

    expect(writeText.mock.calls[0][0]).toContain('> Map the bike stations')
  })
})

describe('ChatPanel turn analytics', () => {
  // A prompt no tracked property could contain by chance
  const PROMPT = 'Size the points by SECRET-PROMPT-91c2'

  beforeEach(() => {
    vi.spyOn(globalContextManager, 'waitForReady').mockResolvedValue({} as ContextLoader)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    getKeysStore().setAcpBridgeUrl(undefined)
  })

  function chatEvents(track: { mock: { calls: unknown[][] } }) {
    return (track.mock.calls as [string, Record<string, unknown>?][]).filter(([event]) =>
      event.startsWith('chat_')
    )
  }

  async function renderPanel(initialMessage?: string) {
    render(
      <ReactFlowProvider>
        <ChatPanel onClose={() => {}} isVisible initialMessage={initialMessage} />
      </ReactFlowProvider>
    )
    await vi.waitFor(() => expect(screen.getByPlaceholderText('Ask for help...')).toBeTruthy())
  }

  async function send(text?: string) {
    if (text !== undefined) {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
    }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    })
  }

  const replyWithTools: ClaudeResponse = {
    message: `I sized them. You asked: ${PROMPT}`,
    toolCalls: [
      { name: 'list_nodes', params: { query: PROMPT }, result: { success: true } },
      { name: 'apply_modifications', params: {}, result: { success: true } },
    ],
  }

  it.each([
    ['anthropic', () => getKeysStore().setBrowserKey('anthropic', 'sk-ant-test')],
    [
      'webllm',
      () => {
        useAgentModelStore.getState().setModel('webllm', WEBLLM_MODELS[0].id)
        getKeysStore().setProviderPreference('webllm')
      },
    ],
  ] as const)('tracks a %s turn without its text', async (provider, setUp) => {
    setUp()
    vi.spyOn(AgentSession.prototype, 'send').mockResolvedValue(replyWithTools)
    const track = vi.spyOn(analytics, 'track')
    await renderPanel()

    await send(PROMPT)
    await send('And make them blue')

    const events = chatEvents(track)
    expect(events.map(([event]) => event)).toEqual([
      'chat_message_sent',
      'chat_response_completed',
      'chat_message_sent',
      'chat_response_completed',
    ])
    expect(events[0][1]).toEqual({
      provider,
      model: expect.any(String),
      source: 'typed',
      lengthBucket: '1-49',
      turnIndex: 1,
      hasScreenshot: false,
    })
    expect(events[1][1]).toEqual(
      expect.objectContaining({ provider, turnIndex: 1, toolCallCount: 2, stopped: false })
    )
    expect(events[2][1]).toEqual(expect.objectContaining({ turnIndex: 2 }))
    expect(JSON.stringify(track.mock.calls)).not.toContain('SECRET-PROMPT')
  })

  it('tracks an ACP turn that fails, without the error text', async () => {
    getKeysStore().setAcpBridgeUrl('ws://localhost:7777/acp')
    getKeysStore().setProviderPreference('acp')
    vi.spyOn(AcpSession, 'connect').mockImplementation(
      async () =>
        ({
          agentName: 'Fake agent',
          models: [],
          currentModel: 'fake-model',
          supportsImages: false,
          send: async () => {
            throw new Error(`The ACP bridge closed the connection while running "${PROMPT}"`)
          },
          reset() {},
          dispose() {},
        }) as unknown as AcpSession
    )
    const track = vi.spyOn(analytics, 'track')
    await renderPanel()

    await send(PROMPT)

    const events = chatEvents(track)
    expect(events.map(([event]) => event)).toEqual(['chat_message_sent', 'chat_response_failed'])
    expect(events[0][1]).toEqual(expect.objectContaining({ provider: 'acp', model: 'fake-model' }))
    expect(events[1][1]).toEqual(
      expect.objectContaining({
        provider: 'acp',
        errorCategory: 'disconnected',
        errorName: 'Error',
        latencyMs: expect.any(Number),
      })
    )
    expect(JSON.stringify(track.mock.calls)).not.toContain('SECRET-PROMPT')
  })

  it('counts a Quick Start request once, and what is typed after it as typed', async () => {
    getKeysStore().setBrowserKey('anthropic', 'sk-ant-test')
    const sendSpy = vi.spyOn(AgentSession.prototype, 'send').mockResolvedValue({ message: 'Done.' })
    const track = vi.spyOn(analytics, 'track')
    await renderPanel(PROMPT)
    // The request sends itself once the session is up
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(screen.getByText('Done.')).toBeTruthy())

    await send('Now animate it')
    // A new conversation puts the request back in the input; it was counted already
    fireEvent.click(screen.getByTitle('Start New Conversation'))
    await vi.waitFor(() =>
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(PROMPT)
    )
    await send('Something else')

    const sources = chatEvents(track)
      .filter(([event]) => event === 'chat_message_sent')
      .map(([, props]) => props?.source)
    expect(sources).toEqual(['quick_start', 'typed', 'typed'])
    expect(JSON.stringify(track.mock.calls)).not.toContain('SECRET-PROMPT')
  })
})
