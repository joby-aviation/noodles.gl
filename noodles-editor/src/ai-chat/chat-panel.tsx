// ChatPanel - Main UI component for Claude AI integration

import { type FC, useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useStore } from 'zustand'
import { type DocMark, docStore, useEditor } from '../editor/doc-store'
import { useUIStore } from '../editor/ui-store'
import type { CustomEndpointConfig, ProviderPreference } from '../noodles/keys-store'
import { useKeysStore } from '../noodles/keys-store'
import { useOpenRouterConnect } from '../noodles/use-openrouter-connect'
import { analytics } from '../utils/analytics'
import { debugAiChat } from '../utils/debug'
import { nudgeFeedback } from '../utils/feedback'
import { AcpSession, type ModelChoice } from './agent/acp/session'
import { getAgentModelStore, useAgentModelStore } from './agent/model-store'
import { createProvider, resolveProviderModel } from './agent/provider-factory'
import {
  type Credentials,
  isOnDevice,
  isProviderReady,
  readyCloudProvider,
  resolveProviderId,
  type SelectableProviderId,
} from './agent/provider-selection'
import { ANTHROPIC_MODELS } from './agent/providers/anthropic'
import { CHROME_MODELS, chromeAvailability } from './agent/providers/chrome'
import {
  fetchHostedStatus,
  getCachedHostedStatus,
  type HostedFailure,
  type HostedStatus,
  HostedTierError,
  hostedMessagesLeft,
  useHostedUsageStore,
} from './agent/providers/hosted'
import {
  cachedOpenRouterFreeModels,
  defaultFreeModel,
  fetchOpenRouterFreeModels,
  OPENROUTER_MODELS,
  type OpenRouterModel,
} from './agent/providers/openrouter'
import {
  FAST_WEBLLM_MODEL,
  formatGb,
  WEBLLM_MODELS,
  webgpuAvailable,
  webllmModelLabel,
} from './agent/providers/webllm'
import { AgentSession, type ChatSession } from './agent/session'
import type { AgentProvider, AgentUsage, DownloadProgress, ProviderId } from './agent/types'
import { webSearchConfigFor } from './agent/web-search'
import { trackChatTurn } from './chat-analytics'
import styles from './chat-panel.module.css'
import { AssistantOnboarding } from './components/assistant-onboarding'
import { ModelDownloadStatus } from './components/model-download-status'
import { loadConversation, saveConversation } from './conversation-history'
import { ConversationHistoryPanel } from './conversation-history-panel'
import { globalContextManager } from './global-context-manager'
import type { DiffLine } from './line-diff'
import { MCPTools } from './mcp-tools'
import { createProposal, type ModificationProposal } from './modification-proposal'
import {
  dismissOnDeviceNotice,
  OnDeviceNotice,
  onDeviceNoticeDismissed,
  SLOW_REPLY_MS,
} from './on-device-notice'
import { composeReply } from './reply-summary'
import { createTurnStore, type PermissionPrompt } from './turn-state'
import type { Message } from './types'

interface ChatPanelProps {
  onClose: () => void
  isVisible: boolean
  initialMessage?: string
}

export const ChatPanel: FC<ChatPanelProps> = ({ onClose, isVisible, initialMessage }) => {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [contextLoading, setContextLoading] = useState(true)
  const [session, setSession] = useState<ChatSession | null>(null)
  const [mcpTools, setMcpTools] = useState<MCPTools | null>(null)
  const [currentConversationId, setCurrentConversationId] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const [contextProgress, setContextProgress] = useState<string>('')
  const [lastUsage, setLastUsage] = useState<AgentUsage | null>(null)
  // Whether the running model takes images. The Capture button is hidden when it
  // does not, since the screenshot would be dropped before it was sent.
  const [providerSupportsImages, setProviderSupportsImages] = useState(false)
  // A manual capture, attached to the next message and then cleared
  const [pendingScreenshot, setPendingScreenshot] = useState<{
    data: string
    format: 'png' | 'jpeg'
  } | null>(null)
  // Whether this browser has a usable built-in model. Only knowable
  // asynchronously, so it starts false and the option stays disabled until then.
  const [chromeAvailable, setChromeAvailable] = useState(false)
  // Whether a local model could run here at all. Same shape as chromeAvailable:
  // asking for a WebGPU adapter is async, so the answer arrives after first paint.
  const [webgpuReady, setWebgpuReady] = useState(false)
  // Only the two on-device providers report one, and only on the first run of a
  // given machine
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null)
  // A provider that would not start. Distinct from a failed message: nothing can
  // be sent at all, so it replaces the panel rather than appearing in it.
  const [providerError, setProviderError] = useState<string | null>(null)
  // The turn in flight, a run still stopping, or a proposal waiting on Accept or
  // Reject. See TurnState for what each phase allows.
  const [turns] = useState(createTurnStore)
  const turn = useStore(turns.store, state => state.turn)
  const loading = turn.phase === 'sending'
  const stopping = turn.phase === 'stopping'
  const streamingText = turn.phase === 'sending' ? turn.streamingText : ''
  const activeTools = turn.phase === 'sending' ? turn.activeTools : []
  const permission = turn.phase === 'sending' ? turn.permission : null
  const pendingProposal = turn.phase === 'proposal' ? turn.proposal : null
  // What a connected ACP agent calls itself and the models it offers. Both come
  // from the agent, so neither is known until it connects.
  const [acpAgent, setAcpAgent] = useState<{
    name: string
    models: ModelChoice[]
    current: string | undefined
  } | null>(null)
  // Bumped by Retry, which reconnects to a bridge that was not running yet
  const [retryKey, setRetryKey] = useState(0)
  // Another project replacing the document is told apart by its load count
  const loadId = useEditor(st => st.loadId)
  const loadIdRef = useRef(loadId)
  // Where the reply running now started, so leaving its conversation can undo its edits
  const runStart = useRef<{ mark: DocMark; loadId: number } | null>(null)

  // Get API keys directly from store (reactive)
  const apiKey = useKeysStore(state => state.getKey('anthropic'))
  const openRouterKey = useKeysStore(state => state.getKey('openrouter'))
  const customEndpoint = useKeysStore(state => state.getCustomEndpoint())
  const acpBridgeUrl = useKeysStore(state => state.acpBridgeUrl)

  // Shared with the settings dialog, so the two cannot disagree about which
  // provider is in use
  const preference = useKeysStore(state => state.getProviderPreference())
  const setPreference = useKeysStore(state => state.setProviderPreference)
  const setStoredModel = useAgentModelStore(state => state.setModel)
  const storedOpenRouterModel = useAgentModelStore(state => state.models.openrouter)
  // WebLLM is the one provider whose readiness depends on a model having been
  // chosen, which is what keeps 'automatic' from starting a multi-gigabyte download
  const storedWebLLMModel = useAgentModelStore(state => state.models.webllm)

  // The free tier. Only the deployed site has it, and asking takes a request, so
  // until the answer arrives the panel waits rather than flash the setup screen.
  const [hostedStatus, setHostedStatus] = useState<HostedStatus | null>(getCachedHostedStatus)
  const [hostedChecked, setHostedChecked] = useState(() => getCachedHostedStatus() !== null)
  const hostedUsed = useHostedUsageStore(state => state.used)
  const hostedExhausted = useHostedUsageStore(state => state.exhausted)
  const recordHostedMessage = useHostedUsageStore(state => state.recordMessage)
  const markHostedExhausted = useHostedUsageStore(state => state.markExhausted)
  const hostedLeft = hostedMessagesLeft(hostedStatus, {
    used: hostedUsed,
    exhausted: hostedExhausted,
  })
  // Setup opened on purpose, over a chat that could otherwise carry on
  const [showSetup, setShowSetup] = useState(false)

  const credentials: Credentials = {
    anthropicKey: apiKey,
    openRouterKey,
    customEndpoint,
    webllmModel: storedWebLLMModel,
    webgpuReady,
    chromeAvailable,
    acpBridgeUrl,
    hostedAvailable: Boolean(hostedStatus?.available),
  }

  // Anthropic unless only another credential is configured, or the user picked
  // otherwise. Falls back when the chosen provider's key has since been cleared.
  const providerId: ProviderId = resolveProviderId({ ...credentials, preference })
  const providerKey = providerId === 'anthropic' ? apiKey : openRouterKey
  // The on-device providers need no key and a custom endpoint carries its own, so
  // readiness is not the same question as "has a key"
  const providerReady = isProviderReady(providerId, credentials)
  const onDevice = isOnDevice(providerId)
  const cloudProvider = readyCloudProvider(credentials)
  const onHostedTier = providerId === 'hosted'
  // Running out mid-conversation keeps the conversation on screen, with setup one
  // click away; opening the panel already out of messages goes straight to setup
  const hostedSpent = onHostedTier && hostedLeft === 0
  const shouldShowOnboarding =
    isVisible &&
    !contextLoading &&
    (showSetup || (hostedChecked && !providerReady) || (hostedSpent && messages.length === 0))
  const [noticeDismissed, setNoticeDismissed] = useState(onDeviceNoticeDismissed)
  const [slowReply, setSlowReply] = useState(false)
  // Free tool-calling models, read from OpenRouter's catalogue rather than a
  // hard-coded list, since which models are free changes month to month
  const [freeModels, setFreeModels] = useState<OpenRouterModel[]>(cachedOpenRouterFreeModels)
  const connect = useOpenRouterConnect()

  // undefined leaves the provider on its own default
  const model = useAgentModelStore(state => state.getModel(providerId))
  const modelGroups = modelGroupsFor(
    providerId,
    customEndpoint,
    freeModels,
    acpAgent?.models,
    hostedStatus?.model
  )
  const modelChoices = modelGroups.flatMap(group => group.models)
  // An ACP agent switches model within its session, so a new choice must not
  // rebuild the session (and restart the agent) the way it does for the others
  const sessionModel = providerId === 'acp' ? undefined : model
  const pickedModel = providerId === 'acp' ? acpAgent?.current : model

  // Get the function to open settings dialog
  const setSettingsDialogOpen = useUIStore(state => state.setSettingsDialogOpen)

  // Deep-links into the tab that configures providers, rather than the one that
  // happened to be open last
  const openProviderSettings = () => {
    window.location.hash = 'ai-provider'
    setSettingsDialogOpen(true)
  }

  // Opens settings dialog to the specific configuration screen for a provider
  const openProviderConfiguration = (providerId: SelectableProviderId) => {
    // Save the preference first so provider switches automatically after config
    setPreference(providerId)

    switch (providerId) {
      case 'anthropic':
        window.location.hash = 'api-keys:anthropic'
        break
      case 'openrouter':
        window.location.hash = 'api-keys:openrouter'
        break
      case 'custom':
        window.location.hash = 'ai-provider'
        break
      case 'webllm':
      case 'acp':
        window.location.hash = 'ai-provider'
        break
      case 'chrome':
        // Chrome requires no config and preference is already set above
        return
    }
    setSettingsDialogOpen(true)
  }

  // Switches straight to a hosted provider that is already set up; otherwise
  // Settings, where OpenRouter is one click and free
  const switchToCloud = () => {
    analytics.track('ai_cloud_suggestion_clicked', {
      from: providerId,
      to: cloudProvider ?? 'settings',
    })
    if (!cloudProvider) return openProviderSettings()
    // Stop the slow reply rather than leave it running; the old session keeps
    // its provider until the reply settles (AgentSession.dispose)
    turns.stop()
    setPreference(cloudProvider)
  }

  const dismissNotice = () => {
    dismissOnDeviceNotice()
    setNoticeDismissed(true)
  }

  // A free-tier reply waits out the provider's per-minute limit in the proxy,
  // which looks like a hang unless the panel says so
  const [hostedSlow, setHostedSlow] = useState(false)
  useEffect(() => {
    if (!loading || !onHostedTier) return
    const timer = setTimeout(() => setHostedSlow(true), HOSTED_SLOW_REPLY_MS)
    return () => {
      clearTimeout(timer)
      setHostedSlow(false)
    }
  }, [loading, onHostedTier])

  // Only on-device replies get the in-reply nudge, and only once one has run long
  useEffect(() => {
    if (!loading || !onDevice) return
    const timer = setTimeout(() => setSlowReply(true), SLOW_REPLY_MS)
    return () => {
      clearTimeout(timer)
      setSlowReply(false)
    }
  }, [loading, onDevice])

  const messagesEndRef = useRef<HTMLDivElement>(null)

  // Subscribe to context loading progress
  useEffect(() => {
    const unsubscribe = globalContextManager.subscribe(state => {
      if (state.status === 'loading') {
        setContextProgress(`Loading ${state.progress.stage}...`)
      } else {
        setContextProgress('')
      }
    })

    return unsubscribe
  }, [])

  // Ask once whether this browser can run a model locally, either way it can.
  // 'downloadable' counts for Chrome: create() then downloads it, which is a wait
  // rather than a failure.
  useEffect(() => {
    let current = true
    chromeAvailability().then(availability => {
      if (current) setChromeAvailable(availability !== 'unavailable')
    })
    webgpuAvailable().then(available => {
      if (current) setWebgpuReady(available)
    })
    return () => {
      current = false
    }
  }, [])

  useEffect(() => {
    let current = true
    fetchHostedStatus().then(status => {
      if (!current) return
      setHostedStatus(status)
      setHostedChecked(true)
    })
    return () => {
      current = false
    }
  }, [])

  // Setting up anything else replaces the free tier, which is what setup was for
  useEffect(() => {
    if (providerId !== 'hosted') setShowSetup(false)
  }, [providerId])

  // Load the free-model list when it could matter: either OpenRouter is in use, or
  // nothing is configured yet and the empty state is about to offer it. Cached for
  // the session, so this is one request at most.
  const needFreeModels = providerId === 'openrouter' || !providerReady
  useEffect(() => {
    if (!needFreeModels) return
    let current = true
    fetchOpenRouterFreeModels().then(models => {
      if (current && models.length > 0) setFreeModels(models)
    })
    return () => {
      current = false
    }
  }, [needFreeModels])

  // A just-connected account has no credit, so leaving the model on the paid
  // default would greet the user with a billing error. Only fills a gap: a model
  // the user picked before is left alone. Waits for the catalogue: a pick made
  // before it arrives can only be the paid default, and a stored model is never
  // revisited.
  useEffect(() => {
    if (connect.status !== 'connected' || storedOpenRouterModel || !freeModels.length) return
    setStoredModel('openrouter', defaultFreeModel(freeModels))
  }, [connect.status, storedOpenRouterModel, freeModels, setStoredModel])

  // Build the session whenever the provider, model, or key changes, or Retry is
  // pressed
  // biome-ignore lint/correctness/useExhaustiveDependencies: retryKey reconnects to a bridge started after the last attempt
  useEffect(() => {
    if (!providerReady) {
      setContextLoading(false)
      setProviderSupportsImages(false)
      return
    }

    // Providers can own resources that outlive a turn — Chrome's holds an
    // on-device session carrying the transcript — so a session this effect built
    // has to be disposed whether it was ever handed to the UI or was superseded
    // while still being built
    let built: ChatSession | null = null
    let cancelled = false

    // Both outcomes report the model that was attempted, so a failed load and a
    // successful one of the same model land under one name
    const attemptedModel =
      resolveProviderModel({ providerId, model: sessionModel, customEndpoint }) ?? 'unconfigured'

    const init = async () => {
      setContextLoading(true)
      setProviderError(null)
      setProviderSupportsImages(false)
      try {
        // Wait for context to be ready (should be instant if already loaded)
        const loader = await globalContextManager.waitForReady()

        const tools = new MCPTools(loader)
        let supportsImages: boolean
        let provider: AgentProvider | null = null

        if (providerId === 'acp') {
          const acp = await AcpSession.connect({
            url: acpBridgeUrl ?? '',
            tools,
            preferredModel: getAgentModelStore().getModel('acp'),
            onPermissionRequest: (request, signal) =>
              new Promise(resolve => {
                const settle = (optionId: string | null) => {
                  signal.removeEventListener('abort', dismiss)
                  turns.clearPermission(prompt)
                  resolve(optionId)
                }
                const dismiss = () => settle(null)
                const prompt: PermissionPrompt = { request, settle }
                // No turn of this conversation asked: an abandoned one winding down
                if (signal.aborted || !turns.requestPermission(prompt)) return resolve(null)
                signal.addEventListener('abort', dismiss, { once: true })
              }),
            onModelsChange: (models, current) =>
              setAcpAgent(agent => (agent ? { ...agent, models, current } : agent)),
            onDisconnect: reason => {
              if (cancelled) return
              setSession(null)
              setProviderError(reason)
            },
          })
          built = acp
          supportsImages = acp.supportsImages
          setAcpAgent({ name: acp.agentName, models: acp.models, current: acp.currentModel })
        } else {
          provider = await createProvider({
            providerId,
            apiKey: providerKey,
            model: sessionModel,
            customEndpoint,
            onDownloadProgress: setDownloadProgress,
          })
          built = new AgentSession(provider, tools, {
            webSearch: webSearchConfigFor({
              providerId,
              model: provider.model,
              anthropicKey: apiKey,
              openRouterKey,
            }),
          })
          supportsImages = provider.supportsImages
        }

        if (cancelled) {
          built.dispose()
          return
        }

        setProviderSupportsImages(supportsImages)
        setMcpTools(tools)
        setSession(built)
        analytics.track('ai_provider_load', {
          provider: providerId,
          model: attemptedModel,
          outcome: 'success',
        })

        // OpenRouter learns which models take images from its catalogue, which
        // may land after this session was built. Ask again once it has (the
        // fetch is shared and cached, so this costs no extra request).
        if (provider?.id === 'openrouter') {
          const openRouter = provider
          fetchOpenRouterFreeModels().then(() => {
            if (!cancelled) setProviderSupportsImages(openRouter.supportsImages)
          })
        }
      } catch (error) {
        debugAiChat('Failed to initialize the assistant:', error)
        setSession(null)
        setProviderError(error instanceof Error ? error.message : String(error))
        analytics.track('ai_provider_load', {
          provider: providerId,
          model: attemptedModel,
          outcome: 'failed',
        })
      } finally {
        setDownloadProgress(null)
        setContextLoading(false)
      }
    }

    init()

    return () => {
      cancelled = true
      built?.dispose()
      setAcpAgent(null)
      turns.clearPermission()
    }
  }, [
    providerId,
    providerKey,
    providerReady,
    sessionModel,
    apiKey,
    openRouterKey,
    customEndpoint,
    acpBridgeUrl,
    retryKey,
  ])

  // Another project replaced the document: stop the run planning against the old one and drop
  // its proposal, which belongs to that document. The load cleared the history its mark points
  // into, so there is nothing to undo.
  useEffect(() => {
    if (loadIdRef.current === loadId) return
    loadIdRef.current = loadId
    if (turns.abandon()) {
      setMessages(prev => [
        ...prev,
        {
          role: 'assistant',
          content: 'Another project was opened, so the proposed graph update was dropped.',
        },
      ])
    }
  }, [loadId, turns])

  // Handle initial message from quick start modal
  // Kept until the next send, so analytics can tell a Quick Start request sent as it arrived
  // from one the user changed first. Each request counts once: a new conversation puts it in
  // the input again, but what is sent from there is typed.
  const quickStartRequestRef = useRef<string | undefined>(undefined)
  const countedQuickStartRef = useRef<string | undefined>(undefined)
  // The request last put in the input. State rather than a ref, so the auto-send
  // below waits for the render where the input holds it.
  const [placedRequest, setPlacedRequest] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (initialMessage && isVisible && messages.length === 0) {
      setInput(initialMessage)
      setPlacedRequest(initialMessage)
      if (countedQuickStartRef.current !== initialMessage) {
        quickStartRequestRef.current = initialMessage
      }
    }
  }, [initialMessage, isVisible, messages.length])

  // The unsent draft, previewed while onboarding hides the input. Read from the
  // input rather than initialMessage: the effect above puts the quick start
  // request there, but the user may have edited or cleared it since.
  const pendingRequest = input.trim() ? input : null

  // Read when onboarding appears rather than tracked as a dependency, so a
  // request arriving while it is open does not count it twice
  const hasPendingRequestRef = useRef(false)
  hasPendingRequestRef.current = pendingRequest !== null
  useEffect(() => {
    if (!shouldShowOnboarding) return
    analytics.track('assistant_onboarding_shown', {
      hasPendingRequest: hasPendingRequestRef.current,
    })
  }, [shouldShowOnboarding])

  // The quick start already asked: send it as soon as there is a model to answer,
  // rather than leave it waiting in the box. The draft rather than initialMessage,
  // since the user may have edited or cleared it. Once per request, so clearing
  // the conversation does not ask it again. Not before the request is in the
  // input: a session already up (the free tier, say) would otherwise read the
  // empty draft of the render that placed it and give up without sending.
  const autoSentRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!initialMessage || autoSentRef.current === initialMessage) return
    if (placedRequest !== initialMessage) return
    if (!session || shouldShowOnboarding || messages.length > 0 || loading) return
    autoSentRef.current = initialMessage
    if (pendingRequest) sendMessage(pendingRequest, 'quick_start')
  })

  // Scroll to the bottom when a message, the reply in progress or the free tier's
  // slow-reply note appears, so a note below the fold is seen
  // biome-ignore lint/correctness/useExhaustiveDependencies: these say when to scroll; the effect reads none of them
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: 'smooth' })
  }, [messages.length, loading, hostedSlow])

  const openSetup = (source: HostedSetupSource) => {
    setShowSetup(true)
    analytics.track('hosted_tier_setup_opened', { messagesLeft: hostedLeft, source })
  }

  const handleSend = () => sendMessage(input)

  const sendMessage = async (text: string, source: 'typed' | 'quick_start' = 'typed') => {
    if (!text.trim() || !session) return
    if (hostedSpent) {
      openSetup('send')
      return
    }
    // Refused while a turn runs or stops, or a proposal waits
    const run = turns.begin()
    if (!run) return
    // Never the text: only that a message went out, and to what
    analytics.track('ai_message_sent', { provider: providerId, source })

    const userMessage: Message = {
      role: 'user',
      content: text,
    }

    setMessages(prev => [...prev, userMessage])
    setInput('')

    // Consumed now rather than when the reply finishes, so a capture taken while
    // it streams stays attached to the next message
    const screenshot = pendingScreenshot
    setPendingScreenshot(null)

    const tracked = trackChatTurn({
      provider: providerId,
      // An ACP agent names its own models; the others resolve the same way a load does
      model:
        providerId === 'acp'
          ? (acpAgent?.current ?? 'unknown')
          : (resolveProviderModel({ providerId, model: sessionModel, customEndpoint }) ??
            'unconfigured'),
      text: input,
      quickStartRequest: quickStartRequestRef.current,
      turnIndex: messages.filter(m => m.role === 'user').length + 1,
      hasScreenshot: Boolean(screenshot),
    })
    if (quickStartRequestRef.current) countedQuickStartRef.current = quickStartRequestRef.current
    quickStartRequestRef.current = undefined

    let proposal: ModificationProposal | null = null
    // Where the run's edits start: Reject comes back here, Accept folds them into one undo step
    const runMark = docStore().mark()
    runStart.current = { mark: runMark, loadId: docStore().get().loadId }
    try {
      const response = await session.send({
        message: text,
        screenshot: screenshot?.data,
        screenshotFormat: screenshot?.format,
        conversationHistory: messages,
        signal: run.signal,
        onEvent: event => {
          if (event.type === 'text_delta') turns.appendText(run.runId, event.text)
          if (event.type === 'tool_call') turns.addTool(run.runId, event.name)
          if (event.type === 'usage') setLastUsage(event.usage)
        },
      })
      // Before the isCurrent check, so a reply that lands after the user moved on still ends
      // its chat_message_sent
      tracked.completed({
        toolCallCount: response.toolCalls?.length ?? 0,
        stopped: run.signal.aborted,
      })
      if (!turns.isCurrent(run.runId)) return
      if (onHostedTier) recordHostedMessage()
      analytics.track('ai_reply_received', {
        provider: providerId,
        outcome: run.signal.aborted ? 'stopped' : 'answered',
        toolCallCount: response.toolCalls?.length ?? 0,
      })

      // The run's edits are on the document already, so the assistant could read what they
      // did; they stay only once the user accepts them
      const after = docStore().get().doc

      // An aborted run still returns whatever it had produced, which is worth
      // keeping — the user stopped it, they did not undo it. A run that ended without
      // words gets a reply saying what it changed.
      const assistantMessage: Message = {
        role: 'assistant',
        content: composeReply({
          text: response.message,
          aborted: run.signal.aborted,
          hitStepLimit: response.hitStepLimit ?? false,
          toolCalls: response.toolCalls ?? [],
          before: runMark.doc,
          after,
        }),
        // Kept so the next turn can answer "why did you do that?" — see
        // MessageToolUse for why the results themselves are not kept
        toolUses: response.toolCalls?.map(call => ({
          name: call.name,
          params: call.params,
          ok: call.result.success,
        })),
      }

      setMessages(prev => [...prev, assistantMessage])

      if (after !== runMark.doc) {
        const made = createProposal(runMark, after)
        if (made.lines.length > 0) {
          proposal = made
          analytics.track('ai_modification_proposed', {
            provider: providerId,
            modificationCount: made.lines.length,
          })
        } else {
          docStore().squash(runMark)
        }
      }
    } catch (error) {
      debugAiChat('Error sending message:', error)
      tracked.failed(error)
      if (!turns.isCurrent(run.runId)) return
      analytics.track('ai_reply_received', {
        provider: providerId,
        outcome: 'failed',
        toolCallCount: 0,
      })

      // Check error type and provide helpful messages
      if (error instanceof HostedTierError && error.failure !== 'other') {
        // Out of messages by the proxy's count, which wins over this browser's
        if (error.failure === 'free_limit') markHostedExhausted()
        analytics.track('hosted_tier_limit_reached', { reason: error.failure })
        setMessages(prev => [
          ...prev,
          {
            role: 'assistant',
            content: HOSTED_FAILURE_REPLY[error.failure],
          },
        ])
        return
      }

      const errorStr = error instanceof Error ? error.message : String(error)
      const errorName = error instanceof Error ? error.name : ''

      const isAuthError =
        errorStr.includes('authentication') ||
        errorStr.includes('401') ||
        errorStr.includes('invalid_api_key') ||
        errorStr.includes('api_key')

      const isChromeError =
        errorName.startsWith('k') || errorStr.includes('kError') || errorStr.includes('Chrome')

      if (isAuthError) {
        setMessages(prev => [
          ...prev,
          {
            role: 'assistant',
            content:
              'Authentication Error: Your API key is invalid. Please check your API key in Settings > API Keys.',
          },
        ])
      } else if (isChromeError) {
        setMessages(prev => [
          ...prev,
          {
            role: 'assistant',
            content:
              '⚠️ Chrome AI encountered an error. Try these steps:\n\n' +
              '1. Check chrome://components for "Optimization Guide On Device Model" - ensure it\'s up to date\n' +
              "2. Verify you're on Chrome 127+ with the Prompt API enabled\n" +
              '3. Restart Chrome and try again\n' +
              '4. Switch to Anthropic or OpenRouter in Settings → AI Provider\n\n' +
              `Technical details: ${errorName ? `${errorName}: ` : ''}${errorStr}`,
          },
        ])
      } else {
        setMessages(prev => [
          ...prev,
          {
            role: 'assistant',
            content: `Error: ${errorStr}`,
          },
        ])
      }
    } finally {
      turns.finish(run.runId, proposal)
    }
  }

  // The edits of a proposal still waiting, which leaving its conversation undoes
  // Leaving a conversation undoes the edits that belong to it: a proposal still waiting, or
  // what a reply still running has done so far (the run is aborted, and makes no more). After
  // another project opened there is nothing of it to undo.
  const revertPending = () => {
    const turn = turns.store.getState().turn
    if (turn.phase === 'proposal') docStore().revert(turn.proposal.mark)
    const start = runStart.current
    if (turn.phase === 'sending' && start && start.loadId === docStore().get().loadId) {
      docStore().revert(start.mark)
    }
  }

  const handleStop = () => {
    turns.stop()
  }

  const acceptProposal = () => {
    const proposal = turns.takeProposal()
    if (!proposal) return
    // One undo entry for the whole run
    docStore().squash(proposal.mark)
    analytics.track('ai_modification_proposal_resolved', {
      provider: providerId,
      outcome: 'accepted',
      modificationCount: proposal.lines.length,
    })
  }

  // Recorded in the conversation so the next turn knows the edit did not land
  const rejectProposal = () => {
    const proposal = turns.takeProposal()
    if (!proposal) return
    analytics.track('ai_modification_proposal_resolved', {
      provider: providerId,
      outcome: 'rejected',
      modificationCount: proposal.lines.length,
    })
    docStore().revert(proposal.mark)
    setMessages(prev => [
      ...prev,
      { role: 'assistant', content: 'Proposal rejected. Its changes were undone.' },
    ])
  }

  const handleManualCapture = async () => {
    if (!mcpTools) return

    const result = await mcpTools.captureVisualization({})
    if (result.success) {
      const data = result.data as { screenshot?: unknown; format?: unknown }
      if (typeof data?.screenshot !== 'string') {
        alert('Failed to capture screenshot: no image data was returned.')
        return
      }
      setPendingScreenshot({
        data: data.screenshot,
        format: data.format === 'png' ? 'png' : 'jpeg',
      })
    } else {
      alert(`Failed to capture screenshot: ${result.error}`)
    }
  }

  const startNewConversation = () => {
    // Auto-save current conversation if it has messages
    if (messages.length > 0 && !currentConversationId) {
      try {
        const id = saveConversation(messages)
        debugAiChat('Auto-saved conversation:', id)
      } catch (error) {
        debugAiChat('Failed to auto-save conversation:', error)
      }
    }

    // Start fresh. A pending proposal, and the reply of a run still in flight,
    // belong to the conversation they came from. An undecided proposal is not
    // accepted by leaving its conversation: its edits are undone.
    revertPending()
    turns.abandon()
    session?.reset?.()
    setMessages([])
    setCurrentConversationId(null)
    setShowHistory(false)
  }

  const handleClose = () => {
    // Closing with a turn in flight should not leave it billing in the background
    turns.stop()

    // Auto-save current conversation if it has messages and hasn't been saved yet
    if (messages.length > 0 && !currentConversationId) {
      try {
        const id = saveConversation(messages)
        setCurrentConversationId(id) // prevent duplicate saves on repeated close
        console.log('Auto-saved conversation on close:', id)
      } catch (error) {
        console.warn('Failed to auto-save conversation on close:', error)
      }
    }

    onClose()
  }

  const loadConversationById = (id: string) => {
    // Auto-save current conversation if it has messages and hasn't been saved
    if (messages.length > 0 && !currentConversationId) {
      try {
        saveConversation(messages)
      } catch (error) {
        debugAiChat('Failed to auto-save before loading:', error)
      }
    }

    const conversation = loadConversation(id)
    if (conversation) {
      revertPending()
      turns.abandon()
      session?.reset?.()
      setMessages(conversation.messages)
      setCurrentConversationId(id)
      setShowHistory(false)
    } else {
      alert('Failed to load conversation')
    }
  }

  if (!isVisible) return null

  if (shouldShowOnboarding) {
    // Opened on purpose from the chat, Close goes back to it
    const backToChat = showSetup
    const closeOnboarding = () => {
      if (backToChat) {
        setShowSetup(false)
        return
      }
      analytics.track('assistant_onboarding_closed', {
        hasPendingRequest: pendingRequest !== null,
      })
      handleClose()
      nudgeFeedback('ai_setup_closed')
    }
    return (
      <div className={styles.chatPanel}>
        {pendingRequest && <PendingRequest text={pendingRequest} />}
        <div className={styles.onboardingBody}>
          <AssistantOnboarding
            connect={connect}
            webgpuReady={webgpuReady}
            openProviderSettings={openProviderSettings}
            onClose={closeOnboarding}
            closeLabel={backToChat ? 'Back to the chat' : undefined}
            request={pendingRequest ?? undefined}
            notice={
              hostedSpent && hostedStatus
                ? `You've used the ${hostedStatus.freeMessages} free messages. Pick a provider to keep going.`
                : undefined
            }
          />
        </div>
      </div>
    )
  }

  if (providerError) {
    return (
      <div className={styles.chatPanel}>
        <div className={styles.chatPanelLoading}>
          <h3>{PROVIDER_LABELS[providerId]} did not start</h3>
          <p>{providerError}</p>
          {providerId === 'chrome' && (
            <p>
              The Prompt API ships in Chrome 148; on an earlier build enable it at{' '}
              <code>chrome://flags/#prompt-api-for-gemini-nano</code>. Either way the model itself
              is a separate ~2GB download — check its status at{' '}
              <code>chrome://on-device-internals</code>. It also needs about 22GB free and either
              4GB of VRAM or 16GB of RAM.
            </p>
          )}
          <div
            style={{ marginTop: '1rem', display: 'flex', gap: '0.5rem', justifyContent: 'center' }}
          >
            <button type="button" onClick={openProviderSettings} className={styles.chatSendBtn}>
              Provider settings
            </button>
            {/* A load that fails on the default is usually GPU memory, which the
                fast model needs about half as much of */}
            {/* The usual cause is a bridge that is not running yet */}
            {providerId === 'acp' && (
              <button
                type="button"
                onClick={() => setRetryKey(key => key + 1)}
                className={styles.chatPanelActionBtn}
              >
                Retry
              </button>
            )}
            {providerId === 'webllm' && model !== FAST_WEBLLM_MODEL && (
              <button
                type="button"
                onClick={() => setStoredModel('webllm', FAST_WEBLLM_MODEL)}
                className={styles.chatPanelActionBtn}
              >
                Try {fastModelLabel()}
              </button>
            )}
            <button type="button" onClick={handleClose} className={styles.chatPanelActionBtn}>
              Close
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (contextLoading || (!hostedChecked && !providerReady)) {
    return (
      <div className={styles.chatPanel}>
        <div className={styles.chatPanelLoading}>
          {providerId === 'webllm' && downloadProgress?.phase ? (
            <ModelDownloadStatus
              progress={downloadProgress}
              model={WEBLLM_MODELS.find(option => option.id === model)}
              onHide={handleClose}
            />
          ) : (
            <>
              <div className={styles.spinner} />
              <p>
                {downloadProgress
                  ? 'Downloading the model…'
                  : contextProgress || 'Loading context…'}
              </p>
            </>
          )}
          {downloadProgress && !downloadProgress.phase && (
            <>
              <progress
                className={styles.downloadProgress}
                value={downloadProgress.loaded}
                max={downloadProgress.total}
              />
              <p className={styles.downloadNote}>
                {formatPercent(downloadProgress)} — {downloadNoteFor(providerId, model)}
              </p>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className={styles.chatPanel}>
      <div className={styles.chatPanelHeader}>
        <h3>Noodles Assistant</h3>
        <div className={styles.chatPanelActions}>
          <button
            type="button"
            className={styles.chatPanelActionBtn}
            onClick={startNewConversation}
            title="Start New Conversation"
          >
            ➕
          </button>
          <button
            type="button"
            className={styles.chatPanelActionBtn}
            onClick={() => setShowHistory(!showHistory)}
            title="Conversation History"
          >
            📋
          </button>
          <button
            type="button"
            className={styles.chatPanelActionBtn}
            onClick={handleClose}
            title="Close"
          >
            ✕
          </button>
        </div>
      </div>

      <div className={styles.chatPanelOptions}>
        <div className={styles.modelPicker}>
          <select
            value={providerId}
            onChange={e => {
              const newProvider = e.target.value as ProviderPreference

              // If provider isn't ready, open config flow instead of switching
              if (newProvider !== 'automatic' && !isProviderReady(newProvider, credentials)) {
                openProviderConfiguration(newProvider)
              } else {
                setPreference(newProvider)
              }
            }}
            className={styles.modelSelect}
            title="Which API the assistant talks to"
          >
            {/* Never picked by hand: it is what runs until something else is set up */}
            {onHostedTier && <option value="hosted">Free tier</option>}
            <option value="anthropic">Anthropic{!apiKey && ' - configure key'}</option>
            <option value="openrouter">OpenRouter{!openRouterKey && ' - configure key'}</option>
            <option value="custom">
              {customEndpoint?.displayName ?? 'Custom endpoint'}
              {!customEndpoint && ' - configure'}
            </option>
            <option
              value="webllm"
              // Picking it opens Settings to the model picker, so the panel doesn't
              // start a multi-gigabyte download on its own
              title="Free, private, no key. Runs on this machine's GPU after a one-time download of a gigabyte or more."
            >
              Local model (on-device, slower)
              {!webgpuReady ? ' - unavailable' : !storedWebLLMModel && ' - choose model'}
            </option>
            <option
              value="chrome"
              // A ~3B on-device model. Saying what it is good for is more use than
              // implying it is a smaller version of the others.
              title="Free, private, no key. Good for single-step edits and questions about the graph; too small to build one."
            >
              Chrome (on-device, slower){!chromeAvailable && ' - unavailable'}
            </option>
            <option
              value="acp"
              title="Claude Code, Codex, Gemini CLI or any other ACP agent, running on this machine through noodles-mcp acp."
            >
              {acpAgent?.name ?? 'ACP agent'}
              {!acpBridgeUrl && ' - configure'}
            </option>
          </select>
          <select
            value={pickedModel ?? modelChoices[0].id}
            onChange={e => {
              const choice = e.target.value
              setStoredModel(providerId, choice)
              if (session instanceof AcpSession) {
                session.setModel(choice).catch(error => {
                  setMessages(prev => [
                    ...prev,
                    {
                      role: 'assistant',
                      content: `Could not switch model: ${error instanceof Error ? error.message : error}`,
                    },
                  ])
                })
              }
            }}
            className={styles.modelSelect}
            // Chrome exposes one model, so there is nothing to choose between
            disabled={modelChoices.length < 2}
            title="Model for this conversation"
          >
            {modelGroups.map(group =>
              group.label ? (
                <optgroup key={group.label} label={group.label}>
                  {group.models.map(choice => (
                    <option key={choice.id} value={choice.id}>
                      {choice.label}
                    </option>
                  ))}
                </optgroup>
              ) : (
                group.models.map(choice => (
                  <option key={choice.id} value={choice.id}>
                    {choice.label}
                  </option>
                ))
              )
            )}
          </select>
          <button
            type="button"
            onClick={openProviderSettings}
            className={styles.settingsGear}
            title="Configure AI provider settings"
          >
            ⚙️
          </button>
          {lastUsage && <span className={styles.usageReadout}>{formatUsage(lastUsage)}</span>}
        </div>
        {providerSupportsImages && (
          <button
            type="button"
            onClick={handleManualCapture}
            className={styles.captureBtn}
            title={
              pendingScreenshot
                ? 'Screenshot attached to your next message'
                : 'Capture current visualization'
            }
          >
            {pendingScreenshot ? '📸 Attached' : '📸 Capture'}
          </button>
        )}
      </div>

      {onDevice && !noticeDismissed && (
        <OnDeviceNotice
          variant="banner"
          cloudLabel={cloudLabelFor(cloudProvider, customEndpoint)}
          onUseCloud={switchToCloud}
          onDismiss={dismissNotice}
        />
      )}

      {onHostedTier && hostedStatus && (
        <div className={styles.hostedBanner}>
          <span>
            {hostedSpent
              ? 'Free messages used.'
              : `Free tier on ${hostedStatus.providerName}: ${hostedLeft} of ${hostedStatus.freeMessages} messages left.`}
          </span>{' '}
          <button
            type="button"
            className={styles.hostedBannerLink}
            onClick={() => openSetup('banner')}
          >
            {hostedSpent ? 'Connect a provider' : 'Use your own model'}
          </button>
        </div>
      )}

      <div className={styles.chatPanelMessages}>
        {messages.length === 0 && (
          <div className={styles.chatPanelWelcome}>
            <h4>Welcome to Noodles.gl AI Assistant!</h4>
            <p>I can help you:</p>
            <ul>
              <li>Create visualizations from scratch</li>
              <li>Modify existing nodes and connections</li>
              <li>Debug issues in your project</li>
              <li>Suggest operators and patterns</li>
              <li>Analyze data and create queries</li>
            </ul>
            <p>Try asking: "Create a heatmap showing density of taxi pickups in NYC"</p>
          </div>
        )}

        {messages.map((msg, idx) => (
          <div
            key={`msg-${idx}-${msg.role}`}
            className={`${styles.chatMessage} ${msg.role === 'user' ? styles.chatMessageUser : styles.chatMessageAssistant}`}
          >
            <div className={styles.chatMessageRole}>
              {msg.role === 'user' ? 'You' : 'Assistant'}
            </div>
            <div className={styles.chatMessageContent}>
              <MessageContent
                content={Array.isArray(msg.content) ? msg.content.join('\n') : msg.content}
              />
            </div>
          </div>
        ))}

        {onHostedTier && !hostedSpent && hostedUsed > 0 && messages.length > 0 && !loading && (
          <HostedNote
            text="The free model is limited, and we highly recommend adding your own."
            action="Add your own model"
            onAction={() => openSetup('nudge')}
          />
        )}

        {loading && (
          <div className={`${styles.chatMessage} ${styles.chatMessageAssistant}`}>
            <div className={styles.chatMessageRole}>Assistant</div>
            <div className={styles.chatMessageContent}>
              {activeTools.length > 0 && (
                <div className={styles.toolTrace}>
                  {activeTools.map((name, idx) => (
                    <span key={`${name}-${idx}`} className={styles.toolTraceRow}>
                      {name}
                    </span>
                  ))}
                </div>
              )}
              {streamingText ? (
                <MessageContent content={streamingText} />
              ) : (
                <div className={styles.typingIndicator}>
                  <span />
                  <span />
                  <span />
                </div>
              )}
              {hostedSlow && (
                <HostedNote
                  text="The free model is shared by everyone using Noodles.gl and allows only a few requests a minute, so this reply can take a minute. Your own model answers faster."
                  action="Add your own model"
                  onAction={() => openSetup('slow_reply')}
                />
              )}
              {slowReply && (
                <OnDeviceNotice
                  variant="slow-reply"
                  cloudLabel={cloudLabelFor(cloudProvider, customEndpoint)}
                  onUseCloud={switchToCloud}
                />
              )}
            </div>
          </div>
        )}

        {permission && (
          <section className={styles.proposalCard} aria-label="Permission request">
            <div className={styles.proposalTitle}>{acpAgent?.name ?? 'The agent'} asks to</div>
            <p>{permission.request.title}</p>
            <div className={styles.proposalActions}>
              {permission.request.options.map(option => (
                <button
                  key={option.optionId}
                  type="button"
                  className={
                    option.kind.startsWith('allow') ? styles.chatSendBtn : styles.chatPanelActionBtn
                  }
                  onClick={() => permission.settle(option.optionId)}
                >
                  {option.name}
                </button>
              ))}
            </div>
          </section>
        )}

        {pendingProposal && (
          <section className={styles.proposalCard} aria-label="Proposed graph update">
            <div className={styles.proposalTitle}>Review graph update</div>
            <p>The map shows these changes. Accept keeps them; Reject undoes them.</p>
            <ul className={styles.proposalDiff}>
              {pendingProposal.lines.map((line, idx) => (
                <li key={`${idx}-${line.text}`}>
                  {line.detail || line.diffs ? (
                    <details open={!!line.diffs}>
                      <summary>{line.text}</summary>
                      {line.diffs?.map(({ param, lines }) => (
                        <ProposalDiff key={param} param={param} lines={lines} />
                      ))}
                      {line.detail && <pre className={styles.proposalDetail}>{line.detail}</pre>}
                    </details>
                  ) : (
                    line.text
                  )}
                </li>
              ))}
            </ul>
            <div className={styles.proposalActions}>
              <button type="button" className={styles.chatSendBtn} onClick={acceptProposal}>
                Accept
              </button>
              <button type="button" className={styles.chatPanelActionBtn} onClick={rejectProposal}>
                Reject
              </button>
            </div>
          </section>
        )}

        <div ref={messagesEndRef} />
      </div>

      <div className={styles.chatPanelInput}>
        <textarea
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              handleSend()
            }
          }}
          placeholder={
            pendingProposal
              ? 'Accept or reject the graph update to continue'
              : hostedSpent
                ? 'Connect a provider to keep going'
                : 'Ask for help...'
          }
          disabled={loading || pendingProposal !== null || hostedSpent}
          rows={3}
        />
        {loading ? (
          <button type="button" onClick={handleStop} className={styles.chatStopBtn}>
            Stop
          </button>
        ) : (
          <button
            type="button"
            onClick={handleSend}
            disabled={!input.trim() || pendingProposal !== null || stopping}
            className={styles.chatSendBtn}
            title={stopping ? 'Waiting for the previous reply to stop' : undefined}
          >
            Send
          </button>
        )}
      </div>

      {showHistory && (
        <ConversationHistoryPanel
          onLoadConversation={loadConversationById}
          onClose={() => setShowHistory(false)}
          currentConversationId={currentConversationId}
        />
      )}
    </div>
  )
}

const PROVIDER_LABELS: Record<ProviderId, string> = {
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  custom: 'The custom endpoint',
  webllm: 'The local model',
  chrome: 'Chrome’s built-in model',
  acp: 'The ACP agent',
  hosted: 'The free tier',
}

// A changed code parameter in the review card: removed lines, added lines, and a few kept
// around them (#303)
function ProposalDiff({ param, lines }: { param: string; lines: DiffLine[] }) {
  const mark = { add: '+ ', del: '- ', same: '  ' } as const
  const cls = { add: styles.codeDiffAdd, del: styles.codeDiffDel, same: '' } as const
  return (
    <section className={styles.codeDiff} aria-label={`Changes to ${param}`}>
      <div className={styles.codeDiffParam}>{param}</div>
      {lines.map((line, i) =>
        line.kind === 'skip' ? (
          <pre key={i} className={`${styles.codeDiffLine} ${styles.codeDiffSkip}`}>
            {`  … ${line.count} unchanged line${line.count === 1 ? '' : 's'}`}
          </pre>
        ) : (
          <pre key={i} className={`${styles.codeDiffLine} ${cls[line.kind]}`}>
            {mark[line.kind]}
            {line.text}
          </pre>
        )
      )}
    </section>
  )
}

function cloudLabelFor(
  providerId: ProviderId | null,
  customEndpoint: CustomEndpointConfig | undefined
): string | null {
  switch (providerId) {
    case 'anthropic':
      return 'Anthropic'
    case 'openrouter':
      return 'OpenRouter'
    case 'custom':
      return customEndpoint?.displayName ?? 'your custom endpoint'
    default:
      return null
  }
}

interface ModelGroup {
  // Omitted for a provider whose models need no grouping, which renders the
  // options bare rather than inside a one-group optgroup
  label?: string
  models: readonly { id: string; label: string }[]
}

// OpenRouter is the only provider with two kinds of model worth separating: the
// free tier a newly connected account can actually use, and the paid shortlist.
// Free comes first because that is what a fresh connection lands on.
function modelGroupsFor(
  providerId: ProviderId,
  customEndpoint: CustomEndpointConfig | undefined,
  freeModels: readonly OpenRouterModel[],
  acpModels: readonly ModelChoice[] | undefined,
  hostedModel: string | undefined
): ModelGroup[] {
  switch (providerId) {
    // Whatever the connected agent offers. An agent that offers no choice runs
    // its own default.
    case 'acp':
      return [{ models: acpModels?.length ? acpModels : [{ id: '', label: 'Agent default' }] }]
    // The proxy picks the model
    case 'hosted':
      return [{ models: [{ id: hostedModel ?? '', label: hostedModel ?? 'Free tier' }] }]
    case 'anthropic':
      return [{ models: ANTHROPIC_MODELS }]
    case 'openrouter':
      if (freeModels.length === 0) return [{ models: OPENROUTER_MODELS }]
      return [
        { label: 'Free', models: freeModels.map(({ id, label }) => ({ id, label })) },
        { label: 'Paid', models: OPENROUTER_MODELS },
      ]
    case 'chrome':
      return [{ models: CHROME_MODELS }]
    // Labelled with their download size, since that is the decision the user is
    // actually making. Older ids stay under compatibility for a saved choice.
    case 'webllm':
      return [
        {
          label: 'Recommended',
          models: WEBLLM_MODELS.filter(m => m.tier !== 'compatibility').map(m => ({
            id: m.id,
            label: webllmModelLabel(m),
          })),
        },
        {
          label: 'Advanced compatibility',
          models: WEBLLM_MODELS.filter(m => m.tier === 'compatibility').map(m => ({
            id: m.id,
            label: webllmModelLabel(m),
          })),
        },
      ]
    // A custom endpoint's model is part of its saved config, so the picker shows
    // it rather than offering a choice this app cannot enumerate
    case 'custom':
      return [
        {
          models: customEndpoint
            ? [
                {
                  id: customEndpoint.model,
                  label: customEndpoint.displayName ?? customEndpoint.model,
                },
              ]
            : [{ id: '', label: 'Not configured' }],
        },
      ]
  }
}

// Both on-device providers download once per machine, but they differ by an order
// of magnitude in size, and a WebLLM model's size is known exactly.
function downloadNoteFor(providerId: ProviderId, model: string | undefined): string {
  if (providerId !== 'webllm') {
    return 'Chrome downloads about 2GB the first time, and only once.'
  }
  const metadata = WEBLLM_MODELS.find(option => option.id === model)
  if (!metadata) return 'A few gigabytes the first time, then it is cached and starts instantly.'
  return `${formatGb(metadata.downloadMb)} the first time, then cached. Needs about ${formatGb(metadata.vramMb)} of GPU memory.`
}

function fastModelLabel(): string {
  const fast = WEBLLM_MODELS.find(option => option.id === FAST_WEBLLM_MODEL)
  return fast ? `${fast.label} (${formatGb(fast.downloadMb)})` : 'a smaller model'
}

function formatPercent(progress: DownloadProgress): string {
  if (!progress.total) return ''
  return `${Math.round((progress.loaded / progress.total) * 100)}%`
}

function formatUsage(usage: AgentUsage): string {
  const tokens = `${formatTokens(usage.inputTokens)} in / ${formatTokens(usage.outputTokens)} out`
  // Only OpenRouter reports a price; Anthropic leaves it to us to look up
  if (usage.costUsd === undefined) return tokens
  return `${tokens} · $${usage.costUsd.toFixed(4)}`
}

function formatTokens(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count)
}

// The draft in the input, usually the quick start request, shown while
// onboarding covers the input so it does not look lost
// Where the free tier's setup was opened from, for hosted_tier_setup_opened
type HostedSetupSource = 'banner' | 'nudge' | 'slow_reply' | 'send'

// How long a free-tier reply runs before the panel says it is waiting on the
// provider's per-minute limit
const HOSTED_SLOW_REPLY_MS = 8_000

// The free tier is one key shared by everyone, so its limits are mostly other
// people's use; the replies say so rather than looking like this user's fault
const HOSTED_FAILURE_REPLY: Record<Exclude<HostedFailure, 'other'>, string> = {
  free_limit: 'That is the end of the free tier. Connect a provider to keep going.',
  shared_limit:
    "Everyone's free messages for today are used up. They reset at midnight UTC, or connect a provider to keep going now.",
  busy: "The free tier is busy with other people's requests. Try again in a minute, or use your own model.",
}

// A note recommending the user's own model over the free tier
const HostedNote: FC<{ text: string; action: string; onAction: () => void }> = ({
  text,
  action,
  onAction,
}) => (
  <div className={styles.hostedNote} role="note">
    <span>{text}</span>
    <button type="button" className={styles.hostedBannerLink} onClick={onAction}>
      {action}
    </button>
  </div>
)

const PendingRequest: FC<{ text: string }> = ({ text }) => (
  <section className={styles.pendingRequest} aria-label="Your request">
    <div className={styles.pendingRequestLabel}>Your request</div>
    <p className={styles.pendingRequestText}>{text}</p>
    <p className={styles.pendingRequestNote}>Connect a model below and it will be sent.</p>
  </section>
)

// Render message content with full markdown support
const MessageContent: FC<{ content: string }> = ({ content }) => {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        code: props => {
          const { children, className, ...rest } = props
          // className is undefined for inline code, defined (even if empty) for code blocks
          const isInline = className === undefined
          return isInline ? (
            <code className={styles.inlineCode} {...rest}>
              {children}
            </code>
          ) : (
            <code className={styles.codeBlock} {...rest}>
              {children}
            </code>
          )
        },
        pre: ({ children }) => <pre className={styles.pre}>{children}</pre>,
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noopener noreferrer" className={styles.link}>
            {children}
          </a>
        ),
        // Disable images to prevent tracking via remote image requests
        img: () => null,
        table: ({ children }) => (
          <div className={styles.tableWrapper}>
            <table className={styles.table}>{children}</table>
          </div>
        ),
        thead: ({ children }) => <thead className={styles.thead}>{children}</thead>,
        tbody: ({ children }) => <tbody className={styles.tbody}>{children}</tbody>,
        tr: ({ children }) => <tr className={styles.tr}>{children}</tr>,
        th: ({ children }) => <th className={styles.th}>{children}</th>,
        td: ({ children }) => <td className={styles.td}>{children}</td>,
        ul: ({ children }) => <ul className={styles.list}>{children}</ul>,
        ol: ({ children }) => <ol className={styles.orderedList}>{children}</ol>,
        li: ({ children }) => <li className={styles.listItem}>{children}</li>,
        h1: ({ children }) => <h1 className={styles.h1}>{children}</h1>,
        h2: ({ children }) => <h2 className={styles.h2}>{children}</h2>,
        h3: ({ children }) => <h3 className={styles.h3}>{children}</h3>,
        p: ({ children }) => <p className={styles.paragraph}>{children}</p>,
        strong: ({ children }) => <strong className={styles.bold}>{children}</strong>,
        em: ({ children }) => <em className={styles.italic}>{children}</em>,
      }}
    >
      {content}
    </ReactMarkdown>
  )
}
