import type { Deck, DeckProps } from '@deck.gl/core'
import { MapLibreOverlay, type MapLibreOverlayProps } from '@deck.gl/maplibre'
import { DeckGL } from '@deck.gl/react'
import { nameOf } from '@noodles.gl/planner'
import { ReactFlowProvider } from '@xyflow/react'
import type { CustomLayerInterface, Map as MapLibre } from 'maplibre-gl'
import {
  forwardRef,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import ReactMapGL, { type MapProps, useControl } from 'react-map-gl/maplibre'
import { WebGLUnavailable } from './components/webgl-unavailable'
import {
  CAMERA_PARAMS,
  cameraControlOf,
  cameraGesture,
  drivingCamera,
  writeCamera,
  writesStatic,
} from './editor/camera-control'
import { CameraToolbar } from './editor/camera-toolbar'
import { currentEngine, engineState, whenShown } from './editor/doc-engine'
import { useDocNoodles } from './editor/doc-noodles'
import { docStore, useEditor } from './editor/doc-store'
import { NextStepBar } from './editor/next-step-bar'
import { pendingKeys, usePendingKeys } from './editor/pending-keys'
import { useUIStore } from './editor/ui-store'
import {
  cameraOf,
  navigates,
  playheadShowsCamera,
  showsCamera,
  useViewportCamera,
  viewportCamera,
} from './editor/viewport-camera'
import { Layout } from './layout'
import { ErrorBoundary } from './noodles/components/error-boundary'
import { useMapClickToEdit } from './noodles/components/map-click-to-edit'
import { SpreadsheetPane } from './noodles/components/spreadsheet-pane/spreadsheet-pane'
import { MapToolLayer } from './noodles/components/tools/map-tool-layer'
import { useMapToolStore } from './noodles/components/tools/map-tool-store'
import { TopMenuBar } from './noodles/components/top-menu-bar'
import { ExportActionsProvider } from './noodles/contexts/export-actions-context'
import { useActiveStorageType, useCurrentDirectory } from './noodles/filesystem-store'
import { agentBench, externalControl } from './noodles/globals'
import { fnWithSource } from './noodles/operators'
import {
  trackDeckInteraction,
  trackMapLibreGesture,
  trackPanelToggled,
} from './noodles/utils/editor-analytics'
import { DEFAULT_RENDER_SETTINGS, type RenderSettings } from './noodles/utils/serialization'
import { PREVIEW_FRAME_DELAY, useDeckDrawLoop } from './render/draw-loop'
import { FrameCounter } from './render/frame-stats'
import { type BasemapLight, type BasemapSky, syncLightAndSky } from './render/map-light-sky'
import type { RenderSource } from './render/render-analytics'
import { isRendering as isExportRunning, setRenderProgress } from './render/render-session'
import {
  calculateRenderSurfaceSize,
  observeRenderSurface,
  setRenderSurfaceSize,
  toRenderSurfacePoint,
} from './render/render-surface-size'
import { captureScreenshot, useRenderer } from './render/renderer'
import { deckRenderingDefaults, mapRenderingDefaults } from './render/rendering-defaults'
import { exposeCanvasToTools } from './render/tool-canvas'
import { TransformScale } from './render/transform-scale'
import {
  exportsTransparentVideo,
  resolveExportSettings,
  setVideoExporter,
  type VideoExporter,
} from './render/video-export'
import { TimelinePanel } from './timeline/components/TimelinePanel'
import { getTimelineStore, useTimelineStore } from './timeline/timeline-store'
import { debugRender } from './utils/debug'
import setRef from './utils/set-ref'
import { reportIfWebGLContextError, useWebGLUnavailable } from './utils/webgl-status'
import { workerSetTimeout } from './utils/worker-timer'

function useSequenceLength() {
  return useTimelineStore(state => state.sequence.length)
}

const DeckGLOverlay = forwardRef<
  Deck,
  MapLibreOverlayProps & {
    renderer: RenderSettings
    isRendering: boolean
  }
>(({ renderer, isRendering, ...props }, ref) => {
  // MapLibreOverlay handles a variety of props differently than the Deck class.
  // https://deck.gl/docs/api-reference/maplibre/overview
  const deck = useControl<MapLibreOverlay>(
    () => new MapLibreOverlay({ ...props, interleaved: true })
  )

  if (!isRendering) {
    deck.setProps({
      ...props,
      // TODO: Cleanup onAfterRender from draw loop as a post-render step instead
      onAfterRender: props.onAfterRender ? props.onAfterRender : () => {},
    })
  } else if (renderer.captureMode === 'preview') {
    // Preview keeps the layers in sync during export. The map's render event drives
    // capture, so onAfterRender is a no-op.
    deck.setProps({ ...props, onAfterRender: () => {} })
  }

  // @ts-expect-error private property
  const deckgl = deck._deck
  // const gl = deckgl?.props.gl

  useDeckDrawLoop({
    deck: deckgl,
    isRendering,
    rendererConfig: renderer,
    props,
  })

  // @ts-expect-error private property
  setRef(ref, deck._deck)
  return null
})

const isMapReady = (map: MapLibre | null) => !map || (map.isStyleLoaded() && map.areTilesLoaded())

// Helper function to evaluate MapLibre layer code using shared fnWithSource utility
function evaluateMapLibreLayerCode(
  code: string,
  params: Record<string, unknown>,
  layerId: string,
  map: MapLibre
): Partial<CustomLayerInterface> {
  const fn = fnWithSource(['params', 'map'], code, layerId)
  const result = fn(params, map)

  if (typeof result !== 'object' || result === null) {
    throw new Error('Layer code must return an object')
  }

  if (typeof result.render !== 'function') {
    throw new Error('Layer code must define a render() method')
  }

  return result as Partial<CustomLayerInterface>
}

export default function TimelineEditor() {
  const mapRef = useRef<MapLibre | null>(null)
  // False from each map render until MapLibre's next idle event (tiles drawn, no fades)
  const mapIdleRef = useRef(false)
  const deckRef = useRef<Deck>(null)
  const renderSurfaceRef = useRef<HTMLDivElement>(null)
  // Session-only handle set by selectRendersDirectory; takes priority over project subdir
  const rendersDirectoryHandleRef = useRef<FileSystemDirectoryHandle | null>(null)
  const customLayersRef = useRef<Set<string>>(new Set())
  // Track style version to trigger layer re-addition after style changes
  const [styleVersion, setStyleVersion] = useState(0)
  // The map from the last onLoad. mapRef alone can't re-run effects once the map has loaded
  const [loadedMap, setLoadedMap] = useState<MapLibre | null>(null)

  // Trigger a redraw of React, mapbox and deck when the renderer state changes,
  // to ensure that the VideoStreamReader in renderer.ts runs
  const [_, setRand] = useState(0)
  const lastRedrawTime = useRef(0)
  const frameCapturedRef = useRef(false)
  // Starts a deck draw pass for a scene without a basemap (set by useDeckDrawLoop below)
  const startDeckPassRef = useRef<() => void>(() => {})
  const redraw = useCallback(() => {
    lastRedrawTime.current = performance.now()
    frameCapturedRef.current = false
    mapRef.current?.redraw()
    deckRef.current?.redraw()
    // No React re-render during an export (below), so ask the draw loop for this frame's pass
    if (isExportRunning()) startDeckPassRef.current()
    // Only trigger React re-renders outside of the render loop — during export this
    // runs every frame and causes CSSStyleRule/DOM churn from React re-renders.
    if (!isExportRunning()) setRand(Math.random())
  }, [])

  const noodles = useDocNoodles()
  const {
    flowGraph,
    nodeSidebar,
    propertiesPanel,
    chatPanel,
    gitHistoryPanel,
    selectedNodeIds,
    ...visualization
  } = noodles

  const setTimelineExpanded = useUIStore(state => state.setTimelineExpanded)

  // Render settings are the document's deck parameters
  const renderSettings = noodles.renderSettings ?? DEFAULT_RENDER_SETTINGS
  // File system state for resolving the renders directory
  const currentDirectory = useCurrentDirectory()
  const activeStorageType = useActiveStorageType()

  const sequenceLength = useSequenceLength()
  const inPoint = useTimelineStore(state => state.sequence.inPoint)
  const outPoint = useTimelineStore(state => state.sequence.outPoint)

  const {
    framerate,
    bitrateMbps,
    bitrateMode,
    codec,
    resolution,
    lod,
    waitForData,
    captureDelay,
    captureMode,
    rendersDirectory,
    sequenceFormat,
  } = renderSettings
  const preview = captureMode === 'preview'
  // Both canvases already have an alpha channel: MapLibre always asks for one, and
  // deck.gl's context keeps the browser default. So transparency needs no new context.
  const exportAlpha = exportsTransparentVideo(renderSettings)

  const { startCapture, startSequenceCapture, captureFrame, isRendering } = useRenderer({
    projectName: noodles.projectName ?? 'render',
    fps: framerate,
    bitrate: bitrateMbps * 1_000_000,
    bitrateMode,
    redraw,
    settle: noodles.settle,
  })

  const isPlaying = useTimelineStore(state => state.playing)
  const doc = useEditor(state => state.doc)
  // Only which camera the playhead picks (a Switch Value's), not the playhead itself: this
  // component renders the whole editor, and the playhead moves every frame of playback
  const activeCameraId = useEditor(state => drivingCamera(state.doc, state.time))
  const cameraControl = useMemo(
    () => cameraControlOf(doc, { isRendering, isPlaying, camera: activeCameraId }),
    [doc, isRendering, isPlaying, activeCameraId]
  )
  const cameraHistoryRef = useRef(cameraGesture())

  // The viewport and the camera view and lock switches are the editor's, per project: an example
  // and a saved project can share a name, so the key says where it lives
  const viewportKey = noodles.projectName && `${activeStorageType}:${noodles.projectName}`
  useEffect(() => {
    viewportCamera().open(viewportKey)
    pendingKeys().clear()
  }, [viewportKey])
  const viewport = useViewportCamera(st => st.viewport)
  const lookThrough = useViewportCamera(st => st.lookThrough)
  const lock = useViewportCamera(st => st.lock)
  // The viewport is a map's: a deck whose camera has no longitude and latitude (an OrbitView's)
  // keeps its own camera. A Map View wired into a deck is still a map.
  const activeCamera = cameraOf(visualization.deckProps?.viewState)
  const geographic = activeCamera !== undefined
  const shownViewport =
    geographic && !showsCamera({ lookThrough, lock, viewport }, isRendering) ? viewport : undefined
  const navigation = isRendering ? 'none' : navigates({ lookThrough, lock }, cameraControl.enabled)
  // Nothing to move until the engine has drawn a camera: deck's controller asserts without one
  const canNavigate =
    !!(shownViewport ?? activeCamera) &&
    (navigation === 'camera' || (navigation === 'viewport' && geographic))
  const cameraNode = doc.nodes.find(n => n.id === cameraControl.nodeId)
  // A locked camera's unkeyed changes, which the map shows over its keyed values
  const pending = usePendingKeys(st => st.values)
  const pendingCamera = useMemo(() => {
    const id = cameraControl.nodeId
    const changed = id ? CAMERA_PARAMS.filter(p => pending[`${id}.${p}`] !== undefined) : []
    if (!id || changed.length === 0) return undefined
    return Object.fromEntries(changed.map(p => [p, pending[`${id}.${p}`]]))
  }, [pending, cameraControl.nodeId])
  // What the map shows instead of the engine's camera: the viewport, or the camera with its
  // unkeyed changes
  const shownCamera =
    shownViewport ??
    (geographic && lookThrough && !isRendering && pendingCamera
      ? { ...activeCamera, ...pendingCamera }
      : undefined)

  // Moving the playhead (scrubbing, stepping, playing) goes back to the camera, unless the
  // viewport is locked
  useEffect(() => {
    let last = docStore().get().time
    return docStore().subscribe(() => {
      const { time } = docStore().get()
      if (time === last) return
      last = time
      // Unkeyed changes belong to the frame they were made on
      pendingKeys().clear()
      const v = viewportCamera()
      if (playheadShowsCamera(v)) v.setLookThrough(true)
    })
  }, [])

  // An edit to a changed parameter's keyframes (typing a value, removing the track, an undo)
  // wins over the change made before it
  useEffect(() => pendingKeys().reconcile(doc), [doc])

  // An export renders the document's camera, keyed values and all
  useEffect(() => {
    if (isRendering) pendingKeys().clear()
  }, [isRendering])

  // Starting playback or an export, or leaving camera view, can stop the map moving the camera
  // mid-drag. Close the gesture then so the next drag is an undo step of its own.
  useEffect(() => {
    if (navigation !== 'camera') cameraHistoryRef.current.finish()
  }, [navigation])

  const beginCameraGesture = useCallback(() => {
    if (navigation === 'camera') cameraHistoryRef.current.begin()
  }, [navigation])

  // Moving the map: the active camera when locked to it, else the viewport, leaving camera view
  const navigate = useCallback(
    (viewState: unknown) => {
      const id = cameraControl.nodeId
      if (navigation === 'camera' && id) {
        // Static parameters change in the document, one undo step a drag; keyframed ones wait,
        // unkeyed, for their keyframe buttons
        const store = docStore()
        let keyed: ReturnType<typeof writeCamera> = { changed: {}, same: [] }
        if (writesStatic(store.get().doc, id))
          store.edit(d => {
            keyed = writeCamera(d, id, viewState, activeCamera)
          }, cameraHistoryRef.current.tag())
        // Every parameter keyframed: nothing in the document changes, so no undo step
        else keyed = writeCamera(store.get().doc, id, viewState, activeCamera)
        pendingKeys().clear(keyed.same)
        pendingKeys().set(store.get().doc, keyed.changed)
        return
      }
      const camera = cameraOf(viewState)
      if (navigation !== 'viewport' || !geographic || !camera) return
      const v = viewportCamera()
      if (v.lookThrough) v.setLookThrough(false)
      v.setViewport(camera)
    },
    [navigation, cameraControl.nodeId, geographic, activeCamera]
  )

  const finishCameraGesture = useCallback(() => {
    cameraHistoryRef.current.finish()
  }, [])

  // If the visualization doesn't supply mapProps (or has a blank mapStyle), disable basemap.
  // A blank mapStyle is treated as transparent — DeckGL renders without map tiles.
  // TODO: Detect if deck is in othorgraphic mode, and disable?
  const basemapEnabled = Boolean(visualization.mapProps?.mapStyle)
  // console.log(rgbaToClearColor(mapState.background))

  // Counts drawn frames for get_render_stats
  const [frames] = useState(() => new FrameCounter())

  // Click a feature to select the node that drew it. Off while a map tool owns clicks,
  // during an export, and when an agent drives the editor.
  const mapToolActive = useMapToolStore(state => state.activeTool !== null)
  const clickToEdit = useMapClickToEdit(
    !isRendering && !mapToolActive && !externalControl && !agentBench
  )

  const visualizationDeckProps = visualization.deckProps
  const deckProps: DeckProps = {
    ...deckRenderingDefaults,
    ...visualizationDeckProps,
    ...(shownCamera && {
      viewState: { ...visualizationDeckProps?.viewState, ...shownCamera },
    }),
    controller: !basemapEnabled && canNavigate,
    // A few pixels of slack so thin arcs and small points can be clicked
    pickingRadius: visualizationDeckProps?.pickingRadius ?? 4,
    getCursor: visualizationDeckProps?.getCursor ?? clickToEdit.getCursor,
    onHover: (info, event) => {
      visualizationDeckProps?.onHover?.(info, event)
      clickToEdit.onHover(info, event)
    },
    onClick: (info, event) => {
      visualizationDeckProps?.onClick?.(info, event)
      clickToEdit.onClick(info)
    },
    onViewStateChange: params => {
      const result = visualizationDeckProps?.onViewStateChange?.(params)
      if (!basemapEnabled) navigate(result ?? params.viewState)
      return result
    },
    onInteractionStateChange: interactionState => {
      visualizationDeckProps?.onInteractionStateChange?.(interactionState)
      // Only deck's controller sets these, so they always come from the user
      trackDeckInteraction(interactionState)
      if (basemapEnabled || navigation !== 'camera') return
      cameraHistoryRef.current.setInteracting(
        Boolean(
          interactionState.isDragging ||
            interactionState.isPanning ||
            interactionState.isRotating ||
            interactionState.isZooming
        )
      )
    },
    onDeviceInitialized: device => {
      visualizationDeckProps?.onDeviceInitialized?.(device)
      redraw()
    },
    onAfterRender: () => {
      visualizationDeckProps?.onAfterRender?.()
      frames.frame()
    },
  }

  // Destructure light and sky since they're applied imperatively via setLight/setSky
  const {
    light,
    sky,
    onMove: visualizationOnMove,
    onMoveStart: visualizationOnMoveStart,
    onMoveEnd: visualizationOnMoveEnd,
    onDragStart: visualizationOnDragStart,
    onZoomStart: visualizationOnZoomStart,
    onRotateStart: visualizationOnRotateStart,
    onPitchStart: visualizationOnPitchStart,
    onError: visualizationOnError,
    ...basemapProps
  } = visualization.mapProps ?? {}
  const mapProps: MapProps = {
    ...mapRenderingDefaults,
    // Preview exports capture on the first render, so tiles must appear without fading in.
    // Leave the key out otherwise: an explicit undefined overrides MapLibre's default and
    // labels never finish fading in, so the map never goes idle.
    ...(isRendering && preview ? { fadeDuration: 0 } : {}),
    onLoad: ({ target: map }) => {
      // Redraw react to ensure hooks check for map ref changes
      mapRef.current = map
      setLoadedMap(map)
      redraw()
    },
    ...basemapProps,
    // The viewport, or the camera's unkeyed changes
    ...(shownCamera ?? {}),
    maxPitch: Math.min(basemapProps?.maxPitch ?? 85, 85),
    interactive: canNavigate,
    dragPan: canNavigate,
    dragRotate: canNavigate,
    scrollZoom: canNavigate,
    boxZoom: canNavigate,
    doubleClickZoom: canNavigate,
    keyboard: canNavigate,
    touchZoomRotate: canNavigate,
    touchPitch: canNavigate,
    // react-map-gl catches MapLibre's constructor error and passes it here, so it never
    // reaches the global handlers. Without a callback it would only log the error.
    onError: event => {
      if (reportIfWebGLContextError(event.error)) return
      if (visualizationOnError) visualizationOnError(event)
      else console.error(event.error)
    },
    onMoveStart: event => {
      visualizationOnMoveStart?.(event)
      beginCameraGesture()
    },
    onMove: event => {
      visualizationOnMove?.(event)
      navigate(event.viewState)
    },
    onMoveEnd: event => {
      visualizationOnMoveEnd?.(event)
      finishCameraGesture()
    },
    onDragStart: event => {
      visualizationOnDragStart?.(event)
      trackMapLibreGesture('pan', event)
    },
    onZoomStart: event => {
      visualizationOnZoomStart?.(event)
      trackMapLibreGesture('zoom', event)
    },
    onRotateStart: event => {
      visualizationOnRotateStart?.(event)
      trackMapLibreGesture('rotate', event)
    },
    onPitchStart: event => {
      visualizationOnPitchStart?.(event)
      trackMapLibreGesture('rotate', event)
    },
  }

  // Apply light and sky imperatively to avoid style reloading, and again after each style load
  useEffect(() => {
    if (!loadedMap) return
    // mapProps types these as MapLibre specs, but they hold MaplibreBasemapOp's fields
    return syncLightAndSky(
      loadedMap,
      light as BasemapLight | undefined,
      sky as BasemapSky | undefined
    )
  }, [loadedMap, light, sky])

  // Manage custom MapLibre layers
  // biome-ignore lint/correctness/useExhaustiveDependencies: styleVersion re-adds the layers after a style reload
  useEffect(() => {
    const map = mapRef.current
    if (!map || !map.isStyleLoaded()) return

    const layerConfigs = visualization.maplibreLayers || []
    const desiredLayerIds = new Set(layerConfigs.map(config => config.id))

    // Remove layers that are no longer in the config
    for (const existingId of customLayersRef.current) {
      if (!desiredLayerIds.has(existingId)) {
        try {
          if (map.getLayer(existingId)) {
            map.removeLayer(existingId)
            debugRender('Removed custom MapLibre layer: %s', existingId)
          }
        } catch (e) {
          debugRender('Error removing custom MapLibre layer %s: %o', existingId, e)
        }
      }
    }

    // Add or update layers
    for (const config of layerConfigs) {
      try {
        const existingLayer = map.getLayer(config.id)

        if (existingLayer) {
          map.removeLayer(config.id)
        }

        const layerImpl = evaluateMapLibreLayerCode(
          config.code,
          config.params || {},
          config.id,
          map
        )

        const customLayer: CustomLayerInterface = {
          ...layerImpl,
          id: config.id,
          type: 'custom',
          renderingMode: config.renderingMode || '3d',
        }

        map.addLayer(customLayer, config.beforeId)
        customLayersRef.current.add(config.id)

        debugRender('Added/updated custom MapLibre layer: %s', config.id)
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e))
        debugRender('Error adding custom MapLibre layer %s: %o', config.id, error)
      }
    }

    customLayersRef.current = desiredLayerIds
  }, [visualization.maplibreLayers, styleVersion])

  // Hooks for the Playwright suite in e2e/: the timeline store, and pendingWork(), which
  // names what is still loading (the graph, deck layers, a basemap not yet idle) so a test
  // knows when to take a screenshot and a timed-out test can say why.
  useEffect(() => {
    const pendingWork = async () => {
      // 'drawn' means the engine has handed the view the store's document and time, but
      // queries and host operators it set off can still be running. whenShown also waits for
      // those and for the view to commit the result; a short timeout keeps each poll short.
      const shown = await whenShown(1000)
      const { status } = engineState()
      const pending: string[] =
        shown && status.kind === 'drawn'
          ? []
          : [status.kind === 'failed' ? `graph (failed: ${status.error})` : 'graph']
      if (basemapEnabled && !mapIdleRef.current) pending.push('basemap')
      // @ts-expect-error layerManager is protected but accessible
      const layers = deckRef.current?.layerManager?.getLayers()
      if (!layers) pending.push('deck')
      for (const layer of layers ?? []) {
        if (!layer.isLoaded) pending.push(`layer ${layer.id}`)
      }
      return pending
    }
    const w = window as Window & { __noodlesTest?: unknown }
    w.__noodlesTest = { getTimelineStore, pendingWork }
    return () => {
      delete w.__noodlesTest
    }
  }, [basemapEnabled])

  // Clean up custom layers on unmount
  useEffect(() => {
    return () => {
      const map = mapRef.current
      if (!map) return

      for (const layerId of customLayersRef.current) {
        try {
          if (map.getLayer(layerId)) {
            map.removeLayer(layerId)
          }
        } catch (e) {
          debugRender('Error removing layer on cleanup: %o', e)
        }
      }
      customLayersRef.current.clear()
    }
  }, [])

  // Handle map style changes - increment styleVersion to trigger layer re-addition
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    const handleStyleData = () => {
      customLayersRef.current.clear()
      setStyleVersion(v => v + 1)
    }

    map.on('styledata', handleStyleData)

    return () => {
      map.off('styledata', handleStyleData)
    }
  }, [])

  // The AI tools read the canvas, deck and frame stats through window globals
  useEffect(() => exposeCanvasToTools(deckRef, frames), [frames])

  // Keep the visualization's own onRender, if it set one
  mapProps.onRender = event => {
    ;(basemapProps as MapProps).onRender?.(event)
    mapIdleRef.current = false
  }

  // Preview exports capture on MapLibre's 'render' event instead of waiting for 'idle'.
  // A render event can fire before the frame has settled, so preview can drop or repeat
  // frames. Final exports keep waiting for idle below.
  useEffect(() => {
    const map = mapRef.current
    if (!map || !isRendering || !preview) return

    const handleRender = () => {
      if (frameCapturedRef.current) return
      if (!isMapReady(map)) return

      if (waitForData) {
        const deck = deckRef.current
        if (
          deck &&
          !deck.props.layers.every(layer => !layer || (!Array.isArray(layer) && layer.isLoaded))
        ) {
          map.triggerRepaint()
          return
        }
      }

      frameCapturedRef.current = true
      debugRender(
        'onRender ready %dms after redraw',
        (performance.now() - lastRedrawTime.current).toFixed(1)
      )
      workerSetTimeout(() => captureFrame(), PREVIEW_FRAME_DELAY)
    }

    map.on('render', handleRender)
    return () => {
      map.off('render', handleRender)
    }
  }, [isRendering, preview, waitForData, captureFrame])

  // onIdle resolves when all data is loaded and drawing has settled. In preview exports
  // it is a fallback in case the render event above misses a frame.
  mapProps.onIdle = ({ target: map }) => {
    mapRef.current = map
    mapIdleRef.current = true
    // Wait for map tiles to load before capturing.
    if (!isMapReady(map)) {
      debugRender('map waiting')
      return
    }
    // During rendering with waitForData, also confirm deck layers have finished loading.
    // mapIdle fires on map tile/style readiness only — it doesn't know about deck layer data.
    if (isExportRunning() && waitForData) {
      const deck = deckRef.current
      if (
        deck &&
        !deck.props.layers.every(layer => !layer || (!Array.isArray(layer) && layer.isLoaded))
      ) {
        debugRender('map idle, waiting for deck layers')
        return
      }
    }
    if (isExportRunning() && preview) {
      if (frameCapturedRef.current) return
      frameCapturedRef.current = true
      debugRender(
        'onIdle fallback %dms after redraw',
        (performance.now() - lastRedrawTime.current).toFixed(1)
      )
      workerSetTimeout(() => captureFrame(), PREVIEW_FRAME_DELAY)
      return
    }
    // This should alert the renderer that the scene is ready to be captured
    // Because onIdle can be synchronous, we need to defer the promise resolution to the next tick.
    // TODO: Perhaps set up the promises refs before the render loop, and then later await the Promise.all?
    // Delay rendering by 200ms so that deck and maplibre can settle before capturing.
    // Use worker timer so this fires even when the tab is switched.
    workerSetTimeout(() => captureFrame(), captureDelay)
  }

  const pureDeckInstance = !basemapEnabled ? deckRef.current : null
  startDeckPassRef.current = useDeckDrawLoop({
    deck: pureDeckInstance,
    isRendering,
    captureFrame,
    rendererConfig: {
      waitForData,
      captureDelay,
      captureMode,
    },
    props: deckProps,
  })

  // The canvas exports record from. With a basemap this is the map canvas: the interleaved
  // deck draws into it. Unlike mapRef, it is there before the map's load event and never
  // outlives a removed basemap.
  const getDeckCanvas = useCallback(
    // @ts-expect-error canvas is protected but accessible
    (): HTMLCanvasElement | null => deckRef.current?.canvas ?? null,
    []
  )

  const startRender = useCallback(
    async (source: RenderSource = 'menu') => {
      if (isExportRunning()) {
        debugRender('Start Render: an export is already running')
        return
      }

      const canvas = getDeckCanvas()
      if (!canvas) {
        debugRender('Start Render: the canvas is not ready yet')
        return
      }

      const result = await startCapture({
        canvas,
        getCanvas: getDeckCanvas,
        codec,
        exportAlpha,
        captureMode,
        // This always scales the video to the specified value, regardless of `canvas` size
        ...resolution,
        startFrame: Math.floor((inPoint ?? 0) * framerate),
        endFrame: Math.floor((outPoint ?? sequenceLength) * framerate),
        source,
        onFrameComplete: setRenderProgress,
      })
      if (result.status === 'error') {
        alert(`Export failed: ${result.error.message}`)
      }
    },
    [
      startCapture,
      getDeckCanvas,
      codec,
      exportAlpha,
      captureMode,
      resolution,
      framerate,
      inPoint,
      outPoint,
      sequenceLength,
    ]
  )

  // The export_video tool's way in. Same canvas and render settings as startRender, but
  // the MP4 comes back as a buffer: the save dialog only opens on a click, which an
  // agent driving the editor cannot make. Always an opaque MP4, whatever exportAlpha says.
  const exportVideoForAgent = useCallback<VideoExporter>(
    (request, onFrameComplete) => {
      if (isExportRunning()) {
        return { status: 'refused', error: 'An export is already running in the editor' }
      }

      const canvas = getDeckCanvas()
      if (!canvas) {
        return {
          status: 'refused',
          error: 'The visualization canvas is not ready yet. Try again once the map has loaded.',
        }
      }

      const { sequence } = getTimelineStore()
      const resolved = resolveExportSettings(request, {
        sequenceLength: sequence.length,
        inPoint: sequence.inPoint,
        outPoint: sequence.outPoint,
        framerate,
        resolution,
        codec,
      })
      if (!resolved.ok) return { status: 'refused', error: resolved.error }

      const { settings } = resolved
      return {
        status: 'started',
        settings,
        result: startCapture({
          canvas,
          getCanvas: getDeckCanvas,
          codec: settings.codec,
          // Must match the capture signal above, which follows the Out node's setting
          captureMode,
          width: settings.width,
          height: settings.height,
          fps: settings.fps,
          startFrame: settings.startFrame,
          endFrame: settings.endFrame,
          target: 'buffer',
          source: 'agent',
          onFrameComplete: (frame, total) => {
            setRenderProgress(frame, total)
            onFrameComplete(frame, total)
          },
        }),
      }
    },
    [startCapture, getDeckCanvas, codec, captureMode, resolution, framerate]
  )

  useEffect(() => {
    setVideoExporter(exportVideoForAgent)
    return () => setVideoExporter(null)
  }, [exportVideoForAgent])

  const takeScreenshot = useCallback(
    async (source: RenderSource = 'menu') => {
      if (!getDeckCanvas()) {
        debugRender('Take Screenshot: the canvas is not ready yet')
        return
      }

      // A screenshot is the camera's, as an export is: from the viewport, look through it first,
      // and let the map draw there, without the camera's unkeyed changes
      const unkeyed = Object.keys(pendingKeys().values).length > 0
      if (!viewportCamera().lookThrough || unkeyed) {
        viewportCamera().setLookThrough(true)
        pendingKeys().clear()
        await mapIdle(mapRef.current)
      }

      const suggestedName = noodles.projectName ?? 'screenshot'
      await captureScreenshot(
        suggestedName,
        () => {
          redraw()
          // Read again: the save dialog can stay open while the basemap is added or removed
          const canvas = getDeckCanvas()
          if (!canvas) throw new Error('The canvas went away while the save dialog was open')
          return canvas
        },
        { source }
      )
    },
    [noodles.projectName, redraw, getDeckCanvas]
  )

  const selectRendersDirectory = useCallback(async () => {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' })
      rendersDirectoryHandleRef.current = handle
      // Persist the folder name in the document so it survives project reloads
      noodles.setRenderSettings?.({ ...renderSettings, rendersDirectory: handle.name })
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') throw e
    }
  }, [noodles.setRenderSettings, renderSettings])

  const exportSequence = useCallback(async () => {
    // Checked before the folder picker, so it doesn't open during an export.
    // startSequenceCapture still claims the session, in case one starts while it is open.
    if (isExportRunning()) {
      debugRender('Export Sequence: an export is already running')
      return
    }
    const canvas = getDeckCanvas()
    if (!canvas) {
      debugRender('Export Sequence: the canvas is not ready yet')
      return
    }

    // Resolve the target directory: session-picked handle > project subdir > user picker
    let rendersDir: FileSystemDirectoryHandle
    if (rendersDirectoryHandleRef.current) {
      rendersDir = rendersDirectoryHandleRef.current
    } else if (activeStorageType !== 'publicFolder' && currentDirectory) {
      try {
        rendersDir = await currentDirectory.getDirectoryHandle(rendersDirectory || 'renders', {
          create: true,
        })
      } catch (e) {
        debugRender('Failed to create renders directory: %o, falling back to picker', e)
        try {
          rendersDir = await window.showDirectoryPicker({ mode: 'readwrite' })
        } catch (err) {
          if ((err as DOMException).name === 'AbortError') return
          throw err
        }
      }
    } else {
      try {
        rendersDir = await window.showDirectoryPicker({ mode: 'readwrite' })
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return
        throw e
      }
    }

    try {
      await startSequenceCapture({
        canvas,
        getCanvas: getDeckCanvas,
        // Basemap scenes use mapProps.onIdle for frame readiness; pure-deck scenes need
        // onAfterRender wired up inside startSequenceCapture via getDeck.
        getDeck: basemapEnabled ? undefined : () => deckRef.current,
        directoryHandle: rendersDir,
        format: sequenceFormat,
        captureDelay,
        captureMode,
        waitForData,
        startFrame: Math.floor((inPoint ?? 0) * framerate),
        endFrame: Math.floor((outPoint ?? sequenceLength) * framerate),
        onFrameStart: (frame, total) => debugRender('Exporting frame %d/%d', frame + 1, total),
        onFrameComplete: (frame, total) => {
          setRenderProgress(frame, total)
          debugRender('Completed frame %d/%d', frame, total)
        },
      })
    } catch (e) {
      // The frames written so far stay in the folder; say why the rest are missing
      alert(`Export failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }, [
    startSequenceCapture,
    getDeckCanvas,
    sequenceLength,
    inPoint,
    outPoint,
    framerate,
    captureDelay,
    captureMode,
    waitForData,
    rendersDirectory,
    sequenceFormat,
    basemapEnabled,
    currentDirectory,
    activeStorageType,
  ])

  // Increase the render target resolution to increase map tile detail.
  // To convert viewport bounds back to their original size, add about 1 to the zoom value.
  const lodResolution = calculateRenderSurfaceSize(resolution, lod)

  // Use fixed resolution for 'fixed' display mode, undefined for 'responsive' mode to use natural dimensions
  const isFixedMode = renderSettings.display === 'fixed'
  const displayResolution = isFixedMode ? lodResolution : undefined
  const renderWidth = lodResolution.width
  const renderHeight = lodResolution.height

  // Publish the render surface size so operators that fit content to the output
  // (e.g. BoundingBoxOp) match what is rendered, in both fixed and responsive modes
  useLayoutEffect(() => {
    if (isFixedMode) {
      setRenderSurfaceSize({ width: renderWidth, height: renderHeight })
      return
    }

    const surface = renderSurfaceRef.current
    if (!surface) return
    return observeRenderSurface(surface, setRenderSurfaceSize)
  }, [isFixedMode, renderWidth, renderHeight])

  // MapLibre follows its container through a ResizeObserver throttled to 50 ms, so it can
  // draw a frame or more at the old size after the LOD or resolution changes, while the
  // interleaved deck shares its canvas. Resize it in the same commit as its container (#728).
  const displayWidth = displayResolution?.width
  const displayHeight = displayResolution?.height
  // biome-ignore lint/correctness/useExhaustiveDependencies: resize only when the map container size changes
  useLayoutEffect(() => {
    const map = mapRef.current
    if (!basemapEnabled || !map) return
    map.resize()
    map.triggerRepaint()
  }, [displayWidth, displayHeight])

  // Without WebGL 2 neither deck.gl nor MapLibre can create a context, so show why instead
  const webglUnavailable = useWebGLUnavailable()

  const renderContent = () => {
    const content = basemapEnabled ? (
      <ReactMapGL style={displayResolution} {...mapProps}>
        <DeckGLOverlay
          ref={deckRef}
          renderer={renderSettings}
          isRendering={isRendering}
          {...deckProps}
        />
        {/* Interactive Draw and Measure tools, armed from the top shelf */}
        <MapToolLayer mapRef={mapRef} basemapEnabled isRendering={isRendering} />
      </ReactMapGL>
    ) : (
      <DeckGL
        ref={ref => setRef(deckRef, ref?.deck)}
        {...deckProps}
        {...(displayResolution || {})}
      />
    )
    return (
      <div
        ref={renderSurfaceRef}
        data-render-surface
        style={{ position: 'relative', width: '100%', height: '100%' }}
        onPointerMove={trackPointer}
      >
        {content}
      </div>
    )
  }

  const topBar = (
    <TopMenuBar
      projectName={noodles.projectName}
      versionedProjectName={noodles.versionedProjectName}
      onSaveProject={noodles.onSaveProject!}
      onSaveAs={noodles.onSaveAs}
      onRename={noodles.onRename}
      onDownload={noodles.onDownload}
      onNewProject={noodles.onNewProject!}
      onImport={noodles.onImport!}
      onOpen={noodles.onOpen}
      onOpenAddNode={noodles.onOpenAddNode}
      showChatPanel={noodles.showChatPanel}
      onChangeShowChatPanel={noodles.onChangeShowChatPanel}
      undoRedoRef={noodles.undoRedoRef!}
      copyControlsRef={noodles.copyControlsRef!}
      reactFlowRef={noodles.reactFlowRef}
      startRender={startRender}
      takeScreenshot={takeScreenshot}
      isRendering={isRendering}
      hasUnsavedChanges={noodles.hasUnsavedChanges}
      savedInBrowser={noodles.savedInBrowser}
      showOverlay={noodles.showOverlay}
      onChangeShowOverlay={noodles.onChangeShowOverlay}
      showDebugInfo={noodles.showDebugInfo}
      onChangeShowDebugInfo={noodles.onChangeShowDebugInfo}
      autoLayoutOnConnect={noodles.autoLayoutOnConnect}
      onChangeAutoLayoutOnConnect={noodles.onChangeAutoLayoutOnConnect}
      spreadsheetVisible={noodles.spreadsheetVisible}
      onChangeSpreadsheetVisible={noodles.onChangeSpreadsheetVisible}
    />
  )

  return (
    <ReactFlowProvider>
      <ExportActionsProvider
        startRender={startRender}
        takeScreenshot={takeScreenshot}
        exportSequence={exportSequence}
        selectRendersDirectory={selectRendersDirectory}
        isRendering={isRendering}
      >
        <Layout
          top={topBar}
          layers={nodeSidebar}
          properties={propertiesPanel}
          timeline={heightPx => (
            <TimelinePanel
              height={heightPx}
              onCollapse={() => {
                trackPanelToggled('timeline', false)
                setTimelineExpanded(false)
              }}
            />
          )}
          flowGraph={flowGraph}
          spreadsheet={<SpreadsheetPane selectedNodeIds={selectedNodeIds ?? []} />}
        >
          {!isRendering && !webglUnavailable && <NextStepBar over="map" />}
          {!isRendering && !webglUnavailable && geographic && (
            <CameraToolbar
              control={cameraControl}
              camera={activeCamera}
              cameraName={cameraNode ? nameOf(cameraNode) : undefined}
              changes={pendingCamera}
            />
          )}
          {webglUnavailable ? (
            // Outside TransformScale, which would shrink it to the render resolution
            <WebGLUnavailable />
          ) : isFixedMode ? (
            <TransformScale
              scale={renderSettings.scaleControl}
              scaleMode={renderSettings.scaleMode}
              width={lodResolution.width}
              height={lodResolution.height}
            >
              <ErrorBoundary title="Visualization Error">{renderContent()}</ErrorBoundary>
            </TransformScale>
          ) : (
            <ErrorBoundary title="Visualization Error">{renderContent()}</ErrorBoundary>
          )}
        </Layout>
        {chatPanel}
        {gitHistoryPanel}
      </ExportActionsProvider>
    </ReactFlowProvider>
  )
}

// Resolves once the map has moved and drawn its tiles, or after a few seconds regardless
function mapIdle(map: MapLibre | null): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 3000)
    // Two frames for React to hand the map its new camera; a map already there and drawn has
    // no idle left to send
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!map || (map.loaded() && !map.isMoving())) done()
        else map.once('idle', done)
      })
    )
  })
}

let pointerFrame = 0

// The pointer, for a document that reads it (a Mouse node, MX or MY), in the render surface's
// own pixels: the surface may be drawn scaled to fit the pane
function trackPointer(e: ReactPointerEvent<HTMLDivElement>) {
  const engine = currentEngine()
  if (!engine?.readsPointer()) return
  const { x, y } = toRenderSurfacePoint(e.currentTarget, e.clientX, e.clientY)
  cancelAnimationFrame(pointerFrame)
  pointerFrame = requestAnimationFrame(() => void engine.setPointer(x, y))
}
