import type { DeckProps, FirstPersonViewState, MapViewState } from '@deck.gl/core'
import type { RefObject } from 'react'

import type { MapProps } from 'react-map-gl/maplibre'
import type { CopyControlsRef, UndoRedoHandlerRef } from './editor/edit-menu'
import type { RenderSettings } from './noodles/utils/serialization'

export type ViewState =
  | MapViewState
  | FirstPersonViewState
  | { [viewId: string]: MapViewState | FirstPersonViewState }

export type BetterMapProps = MapProps & MapViewState
export type BetterDeckProps = Partial<DeckProps & { viewState: ViewState }>

export interface MapLibreLayerConfig {
  id: string
  type: 'custom'
  code: string
  renderingMode?: '2d' | '3d'
  beforeId?: string
  params?: Record<string, unknown>
}

export type Visualization = {
  // Direct component props (no widgets wrapper)
  flowGraph?: React.ReactNode
  nodeSidebar?: React.ReactNode
  propertiesPanel?: React.ReactNode
  chatPanel?: React.ReactNode
  showOverlay?: boolean
  onChangeShowOverlay?: (show: boolean) => void
  showDebugInfo?: boolean
  onChangeShowDebugInfo?: (show: boolean) => void
  autoLayoutOnConnect?: boolean
  onChangeAutoLayoutOnConnect?: (enabled: boolean) => void
  spreadsheetVisible?: boolean
  onChangeSpreadsheetVisible?: (visible: boolean) => void
  selectedNodeIds?: string[]
  // Every value edge in the project (all containers), for tracing what drives the view
  /** The version history panel, while it is open (mod+shift+h). */
  gitHistoryPanel?: React.ReactNode
  // Noodles props for creating menu in timeline-editor
  projectName?: string
  versionedProjectName?: string | null
  getTimelineJson?: () => Record<string, unknown>
  onSaveProject?: () => Promise<void>
  onSaveAs?: () => Promise<void>
  onRename?: () => void
  onDownload?: () => Promise<void>
  onNewProject?: () => Promise<void>
  onImport?: () => Promise<void>
  onOpen?: (projectName?: string) => Promise<void>
  onOpenAddNode?: () => void
  undoRedoRef?: RefObject<UndoRedoHandlerRef | null>
  copyControlsRef?: RefObject<CopyControlsRef | null>
  reactFlowRef?: RefObject<HTMLDivElement>
  showChatPanel?: boolean
  onChangeShowChatPanel?: (show: boolean) => void
  hasUnsavedChanges?: boolean
  // The project is kept in this browser's storage, not in a folder the user picked
  savedInBrowser?: boolean
  // Render settings for video export
  renderSettings?: RenderSettings
  setRenderSettings?: (settings: RenderSettings) => void
  /**
   * Bring the visualization to `time` and resolve once it is on screen: export awaits it after
   * moving the playhead, so no frame is captured before its data is drawn.
   */
  settle?: (time: number) => Promise<void>
  // Visualization props
  mapProps?: BetterMapProps
  deckProps: BetterDeckProps
  maplibreLayers?: MapLibreLayerConfig[]
}
