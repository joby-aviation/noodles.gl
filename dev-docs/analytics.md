# Analytics Integration

Privacy-preserving product analytics using PostHog and Google Analytics to understand feature usage and improve the Noodles.gl editor.

## Overview

Noodles.gl uses both PostHog and Google Analytics for product analytics with a privacy-first approach:

- **Opt-in by default**: Users must explicitly consent before data collection
- **No sensitive data**: Never tracks project names, node data, code, queries, or API keys
- **Manual events only**: No automatic capture or session recording
- **Easy opt-out**: Users can disable anytime in Settings
- **Ad-blocker resilient**: Gracefully handles blocking without breaking the app
- **Error tracking for all users**: Exceptions are logged regardless of consent to maintain application stability

## Setup

### Environment Variables

Add to `.env.local` (see `.env.local.example`):

```env
VITE_POSTHOG_API_KEY=phc_your_key_here
VITE_POSTHOG_HOST=https://us.i.posthog.com  # Optional
VITE_GA_MEASUREMENT_ID=G-XXXXXXXXXX
VITE_POSTHOG_FEEDBACK_SURVEY_ID=0190...     # Optional: the "Send feedback" survey
```

Without `VITE_POSTHOG_FEEDBACK_SURVEY_ID` (or the PostHog key), the app shows no "Send feedback" item, banner link or "Stuck?" link. The deploy workflows read it from the repository variable of the same name.

### Getting Analytics Keys

**PostHog:**
1. Sign up at https://posthog.com (free tier: 1M events/month)
2. Create a new project
3. Copy Project API Key from Project Settings
4. Add to `.env.local`

**Google Analytics:**
1. Sign in at https://analytics.google.com
2. Create a new GA4 property
3. Copy Measurement ID (format: G-XXXXXXXXXX)
4. Add to `.env.local`

## Architecture

### Core Files

| File | Purpose |
|------|---------|
| `src/utils/analytics.ts` | Analytics manager singleton with consent management |
| `src/components/analytics-consent-banner.tsx` | First-visit consent banner |
| `src/components/settings-dialog.tsx` | Settings UI with analytics toggle |
| `src/utils/feedback.ts` | Feedback survey: sending, consent handling, the "Stuck?" nudge store |
| `src/components/feedback-dialog.tsx` | The "Send feedback" form and the "Stuck?" link |
| `src/index.tsx` | Analytics initialization |
| `src/reportWebVitals.ts` | Web Vitals performance tracking |

### Key Features

1. **Consent Management** - localStorage-based user preference persistence
2. **Data Filtering** - Automatic removal of sensitive properties
3. **Error Handling** - Try-catch blocks around all analytics calls
4. **Error Boundary** - Catches analytics component failures
5. **Dual Tracking** - Events sent to both PostHog and Google Analytics when enabled
6. **Opt-out Tracking** - Tracks when users decline consent (to measure opt-out rates)
7. **Privacy Configuration**:
   - PostHog: `opt_out_capturing_by_default: true`, `autocapture: false`, `disable_session_recording: true`
   - Google Analytics: `anonymize_ip: true`, consent mode API

## Currently Tracked Events

### Project Operations

| Event | Properties | Location |
|-------|-----------|----------|
| `project_created` | `method` | menu.tsx |
| `project_imported` | - | menu.tsx |
| `project_saved` | `storageType, promoted, automatic` | project-files.tsx; `automatic` when a new project moves to browser storage on its own |
| `project_downloaded` | `storageType, source` | doc-noodles.tsx, project-files.tsx; `source: 'save'` when Save downloads because the browser has no folder picker |
| `project_save_failed` | `storageType, error` | menu.tsx |
| `project_exported` | `storageType` | menu.tsx |
| `project_opened` | `storageType, source` | menu.tsx, doc-noodles.tsx, project-not-found-dialog.tsx |
| `project_open_failed` | `storageType, error` or `storageType, reason, source` | menu.tsx, doc-noodles.tsx, project-not-found-dialog.tsx |
| `project_permission_granted` | `source` | projects-view.tsx, project-not-found-dialog.tsx |
| `project_permission_denied` | `source, state` | projects-view.tsx, project-not-found-dialog.tsx |
| `project_removed_from_list` | `storageType, source` | projects-view.tsx |
| `project_folder_reconnected` | `source, folderNameChanged` | projects-view.tsx |

Opening a saved project by its URL (`/projects/:name`, which is where Recent projects and the Projects tab go) reports `source`. The Open menu sends no `source`, and its failures send `error` (`load_error`, `migration_error`, `unknown`) instead of `reason`.

- `source`: `url` (the project page loaded the project from storage), `allow_button` (the "Allow access" button on the project page), `choose_folder` (the "Choose folder" button on the project page), `project_list` (a click in Recent projects or the Projects tab) or `project_menu` ("Allow access" in a project's "..." menu)
- `project_removed_from_list` and `project_folder_reconnected` come from a project's "..." menu in the Projects tab or Recent projects. Their `source` is `projects_tab` or `recent_projects`. Removing forgets the remembered folder; it never deletes files. `project_folder_reconnected` is "Choose folder…" pointing the project at a folder with a `noodles.json`; `folderNameChanged` is true when that folder has a different name, which renames the project in the list
- `reason`: the storage error type in snake_case: `permission_prompt` (the browser forgot the folder's permission, usually after a restart, and needs a click to ask again), `permission_denied`, `not_found` (no folder is remembered for the project, or it has no `noodles.json`), `migration_error`, or another storage error such as `security_error` or `unknown`
- `state`: what the browser returned when asked for access: `prompt` (the user dismissed the prompt) or `denied` (blocked)
- A local folder's permission is only requested during a click. The project page reads it without asking, so a `permission_prompt` failure is followed by the "Allow access" button, not a browser prompt.
- Project and folder names are never sent

### Node Operations

| Event | Properties | Location |
|-------|-----------|----------|
| `node_added` | `nodeType` (`comment` for a comment) | use-project-modifications.ts |
| `node_deleted` | `count` | use-project-modifications.ts |
| `edge_added` | `count` | use-project-modifications.ts |
| `edge_deleted` | `count` | use-project-modifications.ts |
| `starter_node_selected` | `operatorType` | doc-noodles.tsx |
| `ai_message_sent` | `provider`, `source` (`typed`, `quick_start` for a Quick Start request that sent itself); never the text | chat-panel.tsx |
| `ai_reply_received` | `provider`, `outcome` (`answered`, `stopped`, `failed`), `toolCallCount` | chat-panel.tsx |
| `ai_modification_proposed` | `provider, modificationCount` | chat-panel.tsx |
| `ai_modification_proposal_resolved` | `provider, outcome, modificationCount` | chat-panel.tsx |

- `outcome`: `accepted`, `rejected`, or `failed` (accepted, but the editor refused the batch)
- `starter_node_selected`: an example opened and the editor selected a node for it (its main layer, or the example's `meta.startNode`), so the parameter pane shows controls. Sent once per example per page load, only for the bundled example file, and never with `?externalControl=true` or agent bench mode. `operatorType` is the node's operator, such as `scatter`

### Editor Interactions

| Event | Properties | Location |
|-------|-----------|----------|
| `field_value_changed` | `fieldType, operatorType, source` | field-edit-analytics.ts (from field-adapter.ts NodeFields.write) |
| `map_feature_clicked` | `operatorType, selected` | map-click-to-edit.tsx |
| `panel_toggled` | `panel, visible` | layout.tsx, timeline-editor.tsx, top-menu-bar.tsx |
| `map_mode_changed` | `mode` | layout.tsx, top-menu-bar.tsx |
| `workspace_selected` | `workspace` | workspace-tabs.tsx |
| `workspace_reset` | `workspace` | top-menu-bar.tsx |
| `area_edited` | `action, editor` | layout.tsx: an area's editor changed (`editor`), or it was split or closed (`split`, `close`) |
| `layer_panel_toggle_visible` | `visible` | layer-stack.tsx, the eye on a layer |
| `layer_reordered` | `from, to, layers` | layer-stack.tsx: a layer dragged, or moved with Alt+Up/Down; positions count from the top |
| `param_linked` | `via, kind, from` | link-drag.tsx: a parameter linked by dragging, port to port (`port`), through a node (`node`), or from a Properties port onto a node graph handle (`graph`); `kind` is the target's parameter kind; `from` is `param` for a reference or `output` for a wire from a value output |
| `color_mode_changed` | `mode, operatorType` | compound-rows.tsx: a layer's Color switched to `solid`, `attribute`, `ramp` or `expression` |
| `map_interacted` | `kind` | editor-analytics.ts (from timeline-editor.tsx) |
| `map_style_changed` | `via` | map-style-rows.tsx: the deck's map style, from the gallery, the style editor, or a reset of its changes (`gallery`, `editor`, `reset`) |
| `map_style_configurator_live` | `on` | map-style-configurator.tsx: the style editor's Live update turned on or off |
| `map_style_property_changed` | `group` | map-style-configurator.tsx: a layer property changed in the style editor's inspector (`paint` or `layout`) |
| `property_driven` | `driver` | param-row.tsx: right-click Drive with made a node to drive a property; `driver` is its operator (`number`, `time`, `math`, `expression`, `map-style`) |
| `camera_view_toggled` | `on, via` | camera-toolbar.tsx: the map looks through the active camera (`on`) or shows the viewport, from the toolbar or Numpad 0 (`via`) |
| `camera_lock_toggled` | `on, view` | camera-toolbar.tsx: the lock pins the view it is in (`view`: `viewport` stays through playhead moves, `camera` moves with the map) |
| `camera_keyed` | `params` | camera-toolbar.tsx: the Key button keyed the camera's unkeyed changes; `params` is how many |
| `chat_opened` | `source` | top-menu-bar.tsx, doc-noodles.tsx |
| `chat_closed` | `source` | top-menu-bar.tsx, doc-noodles.tsx |
| `brushable_histogram_opened` | none | histogram-editor.tsx, when the parameter pane shows a Brushable Histogram |

- `field_value_changed` counts edits the user makes in a parameter's widget in the parameter pane, where the widget writes its parameter, and only when the value changed. Project loads, keyframe playback, undo/redo and AI modifications reach the widgets without a write, so they are not counted. Commits to the same field less than 1 second apart are one edit and send one event after a second of quiet, so dragging a slider or typing sends one event, not one per frame or keystroke.
- `fieldType`: the widget's field type (`number`, `color`, `boolean`, `string-literal`, `code`, ...). `operatorType`: the node's operator (`scatter`). `source`: `properties_panel`. The value, field name, node id and code are never sent.
- `panel`: `sidebar`, `properties`, `timeline` or `spreadsheet`. The sidebar and properties panel are tracked when a resize makes them appear or disappear (dragging the separator, the sidebar chevron, Cmd+F); the timeline when its tab or collapse button is clicked; the spreadsheet from Editor > Show spreadsheet. The timeline opening by itself for an animated project is not counted.
- `mode`: `docked`, `floating` or `underlay` (the map behind the node graph)
- `map_interacted` fires once per page load for each `kind`: `pan`, `zoom` or `rotate` (rotate includes pitch). Only user gestures count: deck's controller interaction state, or MapLibre events that carry the input event that caused them. Camera keyframes and programmatic camera moves are not counted.
- `map_feature_clicked` fires when a click on the map lands on a feature, after the layer's own `onClick` (if any) passed on it. `selected` is true when the editor found the node that drew the feature and selected it; `operatorType` is that node's operator (`scatter`), or `unknown` for a layer no node drew. Drags, clicks on empty map, and clicks while a map tool is armed, during an export, or with `?externalControl=true` are not counted. No ids, coordinates or feature data are sent.
- `chat_opened` `source`: `toolbar` (the top bar's Assistant button) or `quick_start` (the Quick Start dialog's AI path). `chat_closed` `source`: `toolbar` (the same button, labeled Hide while the assistant is open) or `panel` (the panel's own close button).

### Rendering and Export

Tracked in the renderer, not the buttons, so the Export button, the render settings panel and the `export_video` agent tool are each counted once. Every `render_started` is followed by exactly one of `render_completed`, `render_failed` or `render_cancelled`.

| Event | Properties | Location |
|-------|-----------|----------|
| `render_started` | `source, format, codec, captureMode, resolution, frameCount` | render-analytics.ts |
| `render_completed` | started properties + `durationMs` | render-analytics.ts |
| `render_failed` | started properties + `durationMs, errorCategory, errorName, framesDone` | render-analytics.ts |
| `render_cancelled` | started properties + `durationMs` | render-analytics.ts |
| `screenshot_taken` | `source` | renderer.ts (captureScreenshot) |

- `source`: `menu` (the logo menu and the Out node's panel), `toolbar` (the top bar's Export button) or `agent` (the `export_video` tool)
- `format`: `mp4`, `webm` (a transparent video), `png_sequence`, or `exr_sequence`; `codec` (`avc`, `hevc`, `vp9`, `av1`) is sent for `mp4` and `webm` only
- `captureMode`: `final` (waits for each frame to settle) or `preview` (captures on the first render, may drop frames)
- `resolution`: a bucket by the short side (`under_720p`, `720p`, `1080p`, `1440p`, `4k`, `8k`), not exact dimensions
- `durationMs`: wall time from the end of the save dialog to the end of the render
- `errorCategory`: `unsupported_codec`, `frame`, `encoder`, `canvas_replaced` (the recorded canvas was rebuilt mid-export, e.g. by adding or removing the basemap), `timeout` (a frame took too long to draw or read) or `exception`. `errorName` is the error class or DOMException name (`NotAllowedError`). The error message is never sent, since it can contain file paths.

The agent's `capture_visualization` tool is not a `screenshot_taken`: it returns the image to the model rather than saving a file.

### Data Import

When a CSV or JSON table is imported, the editor looks for coordinate columns so it can build a map without the AI assistant. `coordinates_detected` records whether that worked.

| Event | Properties | Location |
|-------|-----------|----------|
| `coordinates_detected` | `source, fileFormat, detected, method, reason, sizedByColumn, rowCountBucket` | use-file-import.ts |
| `quick_start_create_from_file` | `fileSize, mode, detected` | quick-start-modal.tsx |
| `quick_start_file_action_handled` | `mode` | doc-noodles.tsx |

- `source`: `canvas_drop`, `quickstart` or `tools_shelf` (the Import Data dialog)
- `method`: `lat_lng`, `geometry` (a WKT or GeoJSON column) or `none`; `reason` is set only for `none`: `no_rows`, `no_columns` or `out_of_range` (columns named like coordinates whose values aren't longitude and latitude)
- `sizedByColumn`: whether points were sized by a numeric column
- `rowCountBucket`: `0`, `1-99`, `100-999`, `1k-10k`, `10k-100k` or `100k+`, never the exact count
- `mode`: `map` or `chat`. Both import the file into a new project; `chat` also opens the AI assistant. Before October 2026, `chat` opened an example without importing the file.
- Column names, values and file names are never sent

### User Interface

| Event | Properties | Location |
|-------|-----------|----------|
| `analytics_consent_granted` | - | analytics.ts (setConsent) |
| `analytics_consent_denied` | - | analytics.ts (setConsent) |
| `analytics_enabled_in_settings` | - | settings-dialog.tsx |
| `agent_prompt_copied` | `agent` (`claude_code`, `other`), `source` (`assistant_onboarding`), `withRequest` (whether the prompt carried the user's question; never its text) | assistant-onboarding.tsx |
| `acp_bridge_saved` | - | settings-dialog.tsx |
| `acp_bridge_cleared` | - | settings-dialog.tsx |
| `hosted_tier_setup_opened` | `messagesLeft`, `source` (`banner`, `nudge` after the first free reply, `slow_reply` while a reply waits on the provider's limit, `send` when sending with no free messages left) | chat-panel.tsx |
| `hosted_tier_limit_reached` | `reason` (`free_limit`, `shared_limit` for the cap across everyone, `busy`) | chat-panel.tsx |
| `webllm_model_selected` | `model` (a public WebLLM model id), `source` (`assistant_onboarding`, absent from Settings), `cached` (onboarding only: how much of the model this browser already had, `none`, `partial` or `all`) | assistant-onboarding.tsx, settings-dialog.tsx |
| `key_prompt_answered` | `key` (`mapbox`, `googleMaps`, `cesium`), `kind` (`choose`, `overridden`, `rejected`), `source` (`project`, `browser`, `env`) | key-prompts.tsx |
| `key_prompt_dismissed` | `key`, `kind` (as above, or `reload` for the reload notice left after a choice) | key-prompts.tsx |
| `next_step_shown` | `step` (`load-data`, `color-by-column`, `animate-camera`, `export-video`) | next-step-bar.tsx |
| `next_step_clicked` | `step` (as above) | next-step-bar.tsx |
| `webgl_unavailable` | `source` (`probe`: the up-front check found no WebGL 2; `context_error`: deck.gl or MapLibre failed to create a context after it passed) | webgl-unavailable.tsx |

The website's "Use with your AI agent" section sends `agent_prompt_copied` too, with `agent` and `location: 'landing'`, through the site's own PostHog and GA tags (`website/src/components/AgentQuickStart`). Before October 2026 both sent `claude_code_prompt_copied`. The prompt text itself is never sent.

### Feedback

"Send feedback" is a PostHog survey in API mode: the form is ours (`feedback-dialog.tsx`) and sends PostHog's survey events, so responses show in the survey's results and, for visitors with analytics on, link to the session. It opens from the Noodles menu, a "Have feedback?" link in the consent banner (which is not a consent choice; the banner stays), and a one-line "Stuck? Tell us what you were trying to do" link shown after a failed import or after the assistant's setup panel is closed, at most once per browser session (and not at all once the form has been opened).

| Event | Properties | Location |
|-------|-----------|----------|
| `survey sent` | `$survey_id, $survey_submission_id, $survey_completed, $survey_response, $survey_response_1..3, feedbackSource` | feedback.ts (sendFeedback) |
| `survey shown` | `$survey_id, feedbackSource` | feedback.ts, when the form opens |
| `survey dismissed` | `$survey_id, feedbackSource` | feedback.ts, when the form closes unsent |
| `feedback_nudge_shown` | `reason` | feedback.ts (nudgeFeedback) |

- Responses go by question index, so the survey in PostHog must list its questions in this order: `$survey_response` "What were you trying to do?" (open text), `$survey_response_1` "How did you find Noodles?" (single choice, spelled as in `FOUND_VIA_CHOICES`), `$survey_response_2` "What did you ask it?" (open text, sent only with the "ChatGPT / AI assistant" choice), `$survey_response_3` "Email (optional)" (open text). Blank answers are left out.
- `feedbackSource`, and `reason`: `menu`, `consent_banner`, `import_failed` (a canvas drop, the Import Data dialog or the Quick Start dialog could not import a file) or `ai_setup_closed` (Close on the assistant's setup panel)
- These are the only events that carry typed text. None go through `analytics.track`, which strips `email` and would send GA an event name it rejects.
- `survey sent` goes to PostHog's capture endpoint (`/i/v0/e/`) by `fetch`, and the form shows thanks only once PostHog accepts it; `posthog.capture` queues events and can't say whether one arrived. With analytics on (or undecided) it carries the visit's `distinct_id`, `$session_id` and `$current_url`, so the response links to the session.
- **Analytics declined:** nothing is sent until Send, and the form says so. `survey sent` then goes under a new random `distinct_id`, with only the answers, `$process_person_profile: false` and `$geoip_disable: true`: no session, page, device or `feedbackSource`. `survey shown`, `survey dismissed` and `feedback_nudge_shown` are not sent.
- A failed or blocked send shows "Couldn't send" with a link to GitHub issues, and the answers stay in the form to try again. A send that finishes after the form was closed is ignored.

### AI Assistant

| Event | Properties | Location |
|-------|-----------|----------|
| `ai_provider_load` | `provider, model, outcome` | chat-panel.tsx |
| `assistant_onboarding_shown` | `hasPendingRequest` | chat-panel.tsx |
| `assistant_onboarding_closed` | `hasPendingRequest` | chat-panel.tsx |
| `chat_message_sent` | `provider, model, source, lengthBucket, turnIndex, hasScreenshot` | chat-analytics.ts (from chat-panel.tsx) |
| `chat_response_completed` | `provider, model, turnIndex, latencyMs, toolCallCount, stopped` | chat-analytics.ts |
| `chat_response_failed` | `provider, model, turnIndex, latencyMs, errorCategory, errorName` | chat-analytics.ts |
| `webllm_download_started` | `model, sizeMb, resumedMb` | webllm-download.ts |
| `webllm_download_finished` | started properties + `outcome, downloadSeconds, durationSeconds` | webllm-download.ts |
| `webllm_download_abandoned` | started properties + `downloadedMb, percent, phase, durationSeconds` | webllm-download.ts |

- `outcome`: `success` or `failed`. A failed on-device load is usually GPU memory or a missing WebGPU adapter; the error message is never sent.
- `assistant_onboarding_shown` fires each time the panel opens with no provider ready. `assistant_onboarding_closed` fires when its Close button is used, which is only shown before a provider is connected.
- `hasPendingRequest`: whether the panel opened with a request from the Quick Start dialog still unsent. The request text is never sent.
- Every `chat_message_sent` is followed by exactly one of `chat_response_completed` or `chat_response_failed`, for every provider: Anthropic, OpenRouter, a custom endpoint, WebLLM, Chrome and ACP agents. A reply that lands after the user started a new conversation still ends its turn.
- `provider`: `anthropic`, `openrouter`, `custom`, `webllm`, `chrome` or `acp`. `model`: the model id, as in `ai_provider_load`; for ACP, the id the agent reports, or `unknown`.
- `source`: `typed`, `quick_start` (the Quick Start dialog's request, sent as it arrived) or `quick_start_edited` (that request, changed first). The chat has no auto-send or suggested prompts yet.
- `lengthBucket`: the message's length in characters, `1-49`, `50-199`, `200-999`, `1000-4999` or `5000+`. `turnIndex`: 1 for the conversation's first message, counting a loaded conversation's earlier ones.
- `latencyMs`: from Send to the end of the reply. `toolCallCount`: the editor tools the reply called; an ACP agent's own tools (its shell, its file edits) are not counted. `stopped`: the user pressed Stop, and the reply is what had arrived by then.
- `errorCategory`: `auth`, `rate_limit`, `context_length`, `network`, `server` (a 5xx), `disconnected` (the ACP bridge closed) or `unknown`. `errorName` is the error class (`TypeError`). The error message is never sent: providers quote their response, and it can echo the prompt.
- The message, the reply, tool parameters and tool results are never sent.
- `webllm_download_*`: a local model load with something left to fetch. Every `webllm_download_started` is followed by one of `webllm_download_finished` or `webllm_download_abandoned`, unless the tab crashes. A model already in the browser's cache sends none of them (`ai_provider_load` still fires).
- `sizeMb`: the model's weights; `resumedMb`: how much of them the browser had cached when the load started, more than 0 after a reload interrupted an earlier download.
- `webllm_download_finished` `outcome`: `loaded` (the model is ready) or `failed` (usually GPU memory; the error is never sent). `downloadSeconds` runs from the start to the last byte, absent when the load failed before then; `durationSeconds` also covers copying the model onto the GPU.
- `webllm_download_abandoned`: the tab was closed or reloaded first (`pagehide`). `downloadedMb` and `percent` say how far the download got, cached part included; `phase` is `download` or `gpu` (the download was done and the GPU copy was not).

### App Updates

A tab opened before a deploy asks for code-split chunks that no longer exist, so lazy imports such as the chat panel fail. `stale-chunk.ts` decides what to do once per page load.

| Event | Properties | Location |
|-------|-----------|----------|
| `stale_chunk_reload` | `action` | stale-chunk.ts |

- `action`: `reloaded` (no unsaved work, so the page reloaded), `prompted` (the editor's unsaved-changes guard was armed, or sessionStorage is blocked so the 10-second reload guard cannot be stored; a message asked the user to save and reload) or `skipped` (the page already reloaded for this in the last 10 seconds, so the chunk is missing rather than stale)
- The chunk URL and the error message are never sent

### Performance

| Event | Properties | Location |
|-------|-----------|----------|
| `web_vital_measured` | `name, value, rating` | reportWebVitals.ts |

### Error Tracking

Errors are tracked for all users regardless of consent to maintain application stability.

| Event | Properties | Location |
|-------|-----------|----------|
| `$exception` | `source, componentStack` | index.tsx (React 19 error hooks) |

A WebGL context failure ("Failed to create WebGL context", "Failed to initialize WebGL") is not sent as an `$exception`: the map area shows how to turn hardware acceleration on, and `webgl_unavailable` counts it once per page load.

Error sources:
- `react_error_boundary` - Errors caught by an Error Boundary
- `react_uncaught` - Errors not caught by any Error Boundary
- `react_recoverable` - Errors React automatically recovered from

## Adding New Tracking

### Basic Usage

```typescript
import { analytics } from '../utils/analytics'

// Simple event (sent to both PostHog and Google Analytics)
analytics.track('feature_used')

// Event with properties (sent to both PostHog and Google Analytics)
analytics.track('render_started', {
  codec: 'h264',
  resolution: '1920x1080'
})
```

**Note:** All events are automatically sent to both PostHog and Google Analytics when users have consented. No need to call multiple tracking methods.

### Sensitive Data is Auto-Filtered

These properties are automatically removed:
- `projectName`, `fileName`, `nodeId`, `nodeData`, `nodeValue`
- `query`, `code`, `prompt`, `response`, `message`, `content`
- `apiKey`, `token`, `secret`, `key`, `password`
- `username`, `email`, `url`, `path`, `filePath`

### Optional Future Tracking

#### User Interactions (`src/noodles/noodles.tsx`)

```typescript
import { analytics } from '../utils/analytics'

// Keyboard shortcuts
analytics.track('viewer_created', { method: 'keyboard' })
analytics.track('block_library_opened', { method: 'keyboard' })

// Node selection
analytics.track('node_selected')
```

#### Undo/Redo (`src/noodles/components/UndoRedoHandler.tsx`)

```typescript
import { analytics } from '../utils/analytics'

analytics.track('undo_performed')
analytics.track('redo_performed')
```

## Event Naming Conventions

- **Format**: `object_action` (e.g., `project_saved`, `node_deleted`)
- **Tense**: Past tense (`created`, `opened`, `failed`)
- **Case**: snake_case (`ai_panel_opened`)

## Privacy Guidelines

### Safe to Track ✅

- Feature usage (buttons, menus)
- Session duration
- Error types (not details)
- Performance metrics
- Browser/OS (anonymized by PostHog)

### Never Track ❌

- Project names or file names
- Node data or configuration values
- User code, queries, or prompts
- API keys or credentials
- Screenshots or visualizations
- Personal information
- IP addresses

## Testing

### Development Mode

1. Set environment variables in `.env.local` (both PostHog and GA keys)
2. Run `npm start`
3. Accept analytics consent
4. Perform actions
5. View events in:
   - PostHog Live Events
   - Google Analytics Realtime view
   - Browser DevTools Console (if debug logging enabled)

### Debug Logging

Enable verbose logging in `src/utils/analytics.ts`:

```typescript
if (import.meta.env.DEV) {
  posthog.debug(true)  // Change false to true
}
```

For Google Analytics, check the browser console for `gtag` calls or use the GA Debug Mode extension.

### Test Checklist

- [ ] Consent banner shows on first visit
- [ ] Consent persists in localStorage
- [ ] Settings toggle works
- [ ] Events fire when enabled
- [ ] No events fire when disabled
- [ ] App works when PostHog blocked
- [ ] Sensitive data filtered from events

## Dashboard Setup

### Recommended PostHog Insights

1. **Feature Usage** - Event counts over time
2. **User Journey Funnels** - Project creation → Save → Export
3. **Retention** - Daily/weekly active users
4. **Performance** - Web Vitals trends

### Example Queries

```sql
-- Most popular node types
SELECT properties.nodeType, count()
FROM events
WHERE event = 'node_added'
GROUP BY properties.nodeType
ORDER BY count() DESC

-- Render success rate
SELECT
  countIf(event = 'render_completed') /
  countIf(event = 'render_started') * 100 as success_rate
FROM events
```

## GDPR Compliance

The implementation is GDPR-compliant:

- ✅ Clear consent before tracking
- ✅ Easy opt-out mechanism
- ✅ Data minimization
- ✅ No cookies (uses localStorage)
- ✅ Transparent about collection

## Troubleshooting

### Analytics not initializing

- Check `VITE_POSTHOG_API_KEY` and `VITE_GA_MEASUREMENT_ID` are set
- Check browser console for errors
- Verify analytics providers aren't blocked by ad blockers
- Both providers will gracefully fail if blocked without breaking the app

### Events not showing

**PostHog:**
- Ensure user has accepted consent
- Check `analytics.isEnabled()` returns `true`
- Verify API key is correct
- Check PostHog Live Events view

**Google Analytics:**
- Ensure user has accepted consent
- Check browser console for `gtag` calls
- Verify Measurement ID is correct
- Check Google Analytics Realtime view

### Measuring opt-out rates

Both `analytics_consent_granted` and `analytics_consent_denied` events are tracked. The denied event is sent once before disabling tracking, allowing you to measure how many users opt out.

### App breaks when analytics blocked

This shouldn't happen! All analytics calls are wrapped in try-catch blocks. If you see errors:

1. Check error boundaries are working
2. Verify all `analytics.track()` calls are try-catch wrapped
3. Check `analytics.initialize()` error handling for both providers

## Related Documentation

- [Privacy Policy](../docs/privacy-policy.md) - User-facing privacy information
- [Architecture](./architecture.md) - System architecture overview
- [Developing](./developing.md) - Development guidelines
