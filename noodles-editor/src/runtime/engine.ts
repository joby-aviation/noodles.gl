// The engine: a document on one side, DuckDB and deck on the other.
//
// On every change it decides how much work the change is, as d-d-d's editor engine does:
//
//   - a new document is lowered (pure, fast) and its graph compared structurally with the
//     last one. Same structure: only values moved, so `runtime.setValues` routes each one.
//     Different structure: `runtime.setGraph`, which recompiles through the memo.
//   - a new time reuses the lowered document and only re-evaluates the scalar program.
//
// Its output is the visualization object the editor's renderer already draws: deck props with
// layer instances, and MapLibre props for the basemap.

import type { Layer } from '@deck.gl/core'
import {
  type Clock,
  canonicalJson,
  type DocNode,
  type EditorDoc,
  type Graph,
  type Lowered,
  lowerDocument,
  OPERATOR_INDEX,
  parameterValues,
  type RelShape as RelationShape,
  type ResolvedProp,
  type SqlEngine,
  targetCaps,
} from '@noodles.gl/planner'
import type { BasemapLight, BasemapSky } from '../render/map-light-sky'
import { getRenderSurfaceSize } from '../render/render-surface-size'
import { DeckLayerBuilder } from './deck-layers'
import { asCamera } from './deck-ops'
import { parseStyleChanges, styleWithChanges } from './map-style'
import { flatRow, isFeatureCollection, jsRows } from './plain-rows'
import {
  type NodeSql,
  type Preview,
  ProgramRuntime,
  type RuntimeCounters,
  type UpdateReport,
} from './program-runtime'
import { registerNoodlesRamps } from './ramps'
import type { LayerView, ProgramView, Values } from './worker/protocol'

/** Named basemaps the deck node offers, when it has no map style URL of its own. */
export const BASEMAPS: Record<string, string | undefined> = {
  'dark-matter': 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
  positron: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
  voyager: 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json',
  none: undefined,
}

export interface EngineVis {
  deckProps: {
    layers: Layer[]
    viewState: Record<string, unknown>
    views?: unknown[]
    widgets?: unknown[]
    effects?: unknown[]
    /**
     * Which views each layer draws in, from Layer Props' `views`. Always set, null for none: a
     * basemap's overlay merges props, so a filter left out would stay.
     */
    layerFilter: ((context: { layer: Layer; viewport: { id: string } }) => boolean) | null
  }
  mapProps?: Record<string, unknown>
  maplibreLayers?: unknown[]
}

/** Host-side pieces the engine needs but must not import (they pull in the operator library). */
export interface EngineHost {
  runner: {
    run(
      doc: EditorDoc,
      inputs: HostRunInputs
    ): Promise<{ errors: { nodeId: string; message: string }[] }>
    output(nodeId: string, port: string): unknown
    idle(): Promise<void>
    /** Drop every operator's outputs: another project opened. */
    forget?(): Promise<void>
  }
  /** A layer operator's plain-object output as a deck layer. */
  layer(description: { type: string; [key: string]: unknown }): Layer
  widget(description: { type: string; [key: string]: unknown }): unknown
  view(description: unknown): unknown
  /** Extension operators' outputs as deck extensions, with the props they add to a layer. */
  extensions?(values: unknown[]): { extensions: unknown[]; props: Record<string, unknown> }
}

/** A planner output a host operator reads that does not exist yet: the operator waits. */
export const PENDING = Symbol.for('noodles.planner.pending')

export interface HostRunInputs {
  /** A layer, a relation's rows (possibly still loading), or `PENDING`. */
  planner(nodeId: string, port: string): unknown
  slots: ReadonlyMap<string, unknown>
  time: number
  /** One row of SQL over a planner node's rows, for a deck operator's statistic. */
  aggregate?(
    nodeId: string,
    port: string,
    select: (shape: RelationShape) => string
  ): Promise<Record<string, unknown> | undefined> | typeof PENDING
}

export interface EngineOptions {
  /** Runs the document's host operators. Without it, host nodes draw nothing. */
  host?: EngineHost
  /** Bytes of a project asset, for file nodes that read `@/name`. */
  readAsset?: (name: string) => Promise<Uint8Array>
  /** Make bytes readable by DuckDB under a file name. */
  registerFile?: (name: string, bytes: Uint8Array) => Promise<void>
  /** Bytes of a remote file. Defaults to `fetch`. */
  fetchBytes?: (url: string) => Promise<Uint8Array>
  /** Planner layers are pickable, for the editor's click-to-edit. */
  pickable?: boolean
}

type Listener = (vis: EngineVis, report?: UpdateReport) => void

/** Structure of a graph: everything except parameter values, which route without a recompile. */
function structureKey(graph: Graph): string {
  const specs = Object.fromEntries(
    Object.entries(graph.params ?? {}).map(([k, s]) => [k, { ...s, value: typeof s.value }])
  )
  return canonicalJson({ nodes: graph.nodes, functions: graph.functions, specs })
}

/** Rows DuckDB can read: a relation, or a query in parentheses. `hash` changes when they can. */
type Readable = { ref: string; shape: RelationShape; hash: string }

/**
 * What the engine needs of a runtime: a ProgramRuntime in this thread (tests, Node), or the
 * engine worker's proxy (the app).
 */
export interface RuntimeLike {
  readonly counters: RuntimeCounters
  setGraph(graph: Graph, values: Values): Promise<unknown>
  setValues(values: Values): Promise<unknown>
  idle(): Promise<void>
  /** Drop memoized relations and plans: another project, whose files may share names, opens. */
  forget?(): Promise<void>
  layers(): LayerView[]
  program(): ProgramView | undefined
  view(): Record<string, number>
  error(): string | undefined
  preview(nodeId: string, limit?: number): Promise<Preview>
  /** A SELECT of a node's rows, and their shape: its relation, or row-wise nodes over one. */
  nodeSql(nodeId: string, columns?: string[]): Promise<NodeSql | undefined>
  /** Rows of a query as plain objects. */
  query(sql: string): Promise<Record<string, unknown>[]>
  /** A relation's rows as plain objects, decimals and 64-bit integers as numbers. */
  relationRows(
    relation: string,
    vectors?: readonly { name: string; width: number }[]
  ): Promise<Record<string, unknown>[]>
  onUpdate(listener: (report: UpdateReport) => void): () => void
}

/** A runtime in this thread, over an SQL engine. */
export function localRuntime(sql: SqlEngine): RuntimeLike {
  return new ProgramRuntime(sql, { caps: targetCaps('deck-webgl2', undefined) })
}

// A deck's own style with its Style changes applied, or why it couldn't be
interface ChangedStyle {
  key: string
  deck: string
  style?: Record<string, unknown>
  error?: string
  failedAt?: number
}

const STYLE_RETRY_MS = 5000

const CAMERA = ['longitude', 'latitude', 'zoom', 'pitch', 'bearing']

/**
 * A view without the camera values that didn't evaluate: a reference to a deleted node reads
 * NaN, and MapLibre throws on a NaN pitch, taking the editor down with the map. The parameter's
 * error says what is wrong; the map keeps drawing meanwhile.
 */
export function finiteCamera(view: Record<string, unknown>): Record<string, unknown> {
  const out = { ...view }
  for (const k of CAMERA) {
    if (k in out && !(typeof out[k] === 'number' && Number.isFinite(out[k]))) delete out[k]
  }
  return out
}

export class Engine {
  readonly runtime: RuntimeLike
  private readonly builder: DeckLayerBuilder
  private readonly listeners = new Set<Listener>()
  private readonly registered = new Set<string>()
  private doc?: EditorDoc
  private lowered?: Lowered
  private structure?: string
  private time = 0
  private pointer?: { x: number; y: number }
  private slots: ReadonlyMap<string, unknown> = new Map()
  /**
   * Runs, one at a time: every step the engine takes (a run, a project switch) waits for the
   * one before. `pending` is the last step queued, `queued` the run that hasn't started yet.
   * A change made while a run is under way joins `queued`, which reads the document, time and
   * pointer when it starts: however many changes arrive, one run follows the current one.
   */
  private pending: Promise<unknown> = Promise.resolve()
  private queued?: Promise<void>
  /**
   * A project switch under way: the forgetting, queued behind the last project's runs. A
   * document set meanwhile waits in `next`, so a run queued before the switch, which reads the
   * engine's document when it starts, never runs it over the last project's files.
   */
  private switching?: Promise<void>
  private next?: { doc: EditorDoc; time: number }
  private built = new Map<string, Layer[]>()
  // A planner layer's extensions, built once for the extension values wired to it
  private readonly extended = new Map<
    string,
    { values: unknown[]; extensions: unknown[]; props: Record<string, unknown> }
  >()
  private hostErrors: { nodeId: string; message: string }[] = []
  /** `nodeId.port` -> the query reading rows a host operator handed to planner nodes. */
  private readonly hostTables = new Map<string, string>()
  private readonly tableFiles = new WeakMap<object, string>()
  private tableCount = 0
  /** `@/name` layer props (an icon atlas, a mesh) as object URLs deck can fetch, or why not. */
  private readonly assetUrls = new Map<string, { url?: string; error?: string }>()

  constructor(
    backend: SqlEngine | RuntimeLike,
    private readonly options: EngineOptions = {}
  ) {
    registerNoodlesRamps()
    this.builder = new DeckLayerBuilder({ pickable: options.pickable })
    this.runtime = 'setGraph' in backend ? backend : localRuntime(backend)
    this.runtime.onUpdate(report => this.emit(report))
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Every parameter's value at the last evaluation, by `nodeId.param`, and number outputs. */
  slotValues(): ReadonlyMap<string, unknown> {
    return this.slots
  }

  lowering(): Lowered | undefined {
    return this.lowered
  }

  /** A host operator's output after its last run. */
  hostOutput(nodeId: string, port: string): unknown {
    return this.options.host?.runner.output(nodeId, port)
  }

  /**
   * Host operators that failed on the last run, project files a layer names that didn't read,
   * and Style changes whose style didn't load.
   */
  errors(): { nodeId: string; message: string }[] {
    const style = this.changedStyle
    const errors = [...this.hostErrors, ...this.assetErrors()]
    return style?.error ? [...errors, { nodeId: style.deck, message: style.error }] : errors
  }

  /**
   * A different project is opening. Its files can share names with this one's (`@/data.csv`),
   * relations are memoized by the SQL that names them, and node ids repeat across projects, so
   * drop all of it: the next setDoc registers this project's files and compiles from nothing.
   * The last project's runs finish first; nothing runs it again once this is called.
   */
  openProject(): Promise<void> {
    this.doc = undefined
    this.lowered = undefined
    this.next = undefined
    // A change from now on is the new project's: it runs after the forgetting, not before
    this.queued = undefined
    const switching = this.enqueue(async () => {
      this.registered.clear()
      this.revokeAssetUrls()
      this.structure = undefined
      this.built.clear()
      this.extended.clear()
      this.hostTables.clear()
      // Host reads are keyed by relation hash, which another project with the same files and
      // graph repeats
      this.aggregates.clear()
      this.features.clear()
      this.rows.clear()
      this.loadedRows.clear()
      // Host operators are kept by node id, which repeats too: a CodeOp with the same inputs
      // would hand on the last project's output
      try {
        await this.options.host?.runner.forget?.()
        await this.runtime.forget?.()
      } finally {
        if (this.switching === switching) this.switching = undefined
        // The document set since this was called, if any, is the next project's
        if (this.next) {
          this.doc = this.next.doc
          this.time = this.next.time
          this.next = undefined
          this.lower()
        }
      }
    })
    this.switching = switching
    return switching
  }

  /** Queue a step behind every step queued so far. */
  private enqueue<T>(step: () => Promise<T>): Promise<T> {
    const next = this.pending.then(step)
    this.pending = next.catch(() => undefined)
    return next
  }

  /** Show a document: a structural edit recompiles, a value edit only rebinds. */
  setDoc(doc: EditorDoc, time = this.time): Promise<void> {
    if (this.switching) {
      this.next = { doc, time }
      // The switch reports its own failure; the document runs either way
      return this.switching.catch(() => undefined).then(() => this.update())
    }
    this.doc = doc
    // A file that failed to read may have been added since: an edit tries it again
    for (const [name, asset] of this.assetUrls) if (asset.error) this.assetUrls.delete(name)
    this.time = time
    this.lower()
    return this.update()
  }

  private lower(): void {
    if (!this.doc) return
    this.lowered = lowerDocument(this.doc, {
      hostTable: (nodeId, port) => this.hostTables.get(`${nodeId}.${port}`),
      external: this.hostValues(),
    })
  }

  /** Whether the document reads the pointer: a Mouse node, or MX or MY in an expression. */
  readsPointer(): boolean {
    return !!this.lowered?.scalars.readsPointer()
  }

  /** Move the pointer, in CSS pixels over the map. Like the playhead, it only re-evaluates. */
  setPointer(x: number, y: number): Promise<void> {
    if (this.pointer?.x === x && this.pointer.y === y) return this.pending.then(() => undefined)
    this.pointer = { x, y }
    return this.update()
  }

  /** Move the playhead. Only the scalar program re-evaluates; routes decide the rest. */
  setTime(seconds: number): Promise<void> {
    this.time = seconds
    return this.update()
  }

  /** Resolves when everything the last change set in motion has finished. */
  async settle(): Promise<void> {
    await this.pending
    await this.runtime.idle()
    await this.options.host?.runner.idle()
  }

  vis(): EngineVis {
    this.buildPlannerLayers()
    const deck = this.deckNode()
    const host = this.options.host
    const into = (port: string) =>
      (this.doc?.edges ?? [])
        .filter(e => deck && e.target === deck.id && e.targetPort === port)
        .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    const hostValues = (port: string) =>
      into(port).flatMap(e => {
        const v = host?.runner.output(e.source, e.sourcePort)
        return v === undefined ? [] : Array.isArray(v) ? v : [v]
      })

    // Draw order is the deck's edge order, planner and host layers alike.
    const layers = into('layers').flatMap(e => {
      // A planner node's output is the IR layer it lowered to: a switch's is the one it chose.
      const planned = this.built.get(this.lowered?.outputs[e.source]?.[e.sourcePort] ?? e.source)
      if (planned) return this.withExtensions(e.source, planned)
      const v = host?.runner.output(e.source, e.sourcePort)
      return (Array.isArray(v) ? v : v ? [v] : []).flatMap(item => this.asLayer(item))
    })
    const viewStateEdge = into('viewState')[0]
    // A camera, or a point or bounds read as one
    const hostView = viewStateEdge
      ? asCamera(
          host?.runner.output(viewStateEdge.source, viewStateEdge.sourcePort),
          getRenderSurfaceSize()
        )
      : undefined
    // A deck with its own views and no map (an OrbitView, say) keeps the view's own camera:
    // the deck node's longitude and latitude mean nothing to it.
    const geographic = !!(deck && styleOf(deck)) || into('views').length === 0
    const view = finiteCamera({ ...(geographic ? this.runtime.view() : {}), ...(hostView ?? {}) })
    // A style wired into the deck (a configured one, an object) wins over its URL
    const wiredStyle = into('par:mapStyle')[0]
    const configured = wiredStyle
      ? host?.runner.output(wiredStyle.source, wiredStyle.sourcePort)
      : undefined
    if (configured !== undefined || !deck) this.changedStyle = undefined
    const mapStyle = (configured ?? (deck ? this.styleWithChanges(deck) : undefined)) as
      | string
      | Record<string, unknown>
      | undefined
    const views = hostValues('views').map(v => host?.view(v))
    const widgets = hostValues('widgets').map(w => host?.widget(w as { type: string }))
    const effects = hostValues('effects')
    const layerFilter = views.length ? this.layerFilter(deck?.id) : null
    return {
      deckProps: {
        layers: this.withMaskLayers(layers),
        viewState: view,
        ...(views.length ? { views } : {}),
        layerFilter,
        ...(widgets.length ? { widgets } : {}),
        ...(effects.length ? { effects } : {}),
      },
      mapProps: mapStyle
        ? {
            mapStyle,
            projection: String(deck?.params.projection ?? 'mercator'),
            ...view,
            ...(deck ? this.lightAndSky(deck) : {}),
          }
        : undefined,
      maplibreLayers: hostValues('maplibreLayers'),
    }
  }

  /**
   * A planner layer with the extensions wired to its node. The extension instances are built
   * once per set of extension values, as deck resets a layer whose extensions change.
   */
  private withExtensions(nodeId: string, layers: Layer[]): Layer[] {
    const host = this.options.host
    const values = (this.doc?.edges ?? [])
      .filter(e => e.target === nodeId && e.targetPort === 'par:extensions')
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map(e => host?.runner.output(e.source, e.sourcePort))
      .filter(v => v !== undefined && v !== null)
    if (values.length === 0 || !host?.extensions) return layers
    let built = this.extended.get(nodeId)
    if (
      !built ||
      built.values.length !== values.length ||
      built.values.some((v, i) => v !== values[i])
    ) {
      built = { values, ...host.extensions(values) }
      this.extended.set(nodeId, built)
    }
    const { extensions, props } = built
    return layers.map(l => l.clone({ ...props, extensions } as never))
  }

  private filterFor?: { key: string; filter: NonNullable<EngineVis['deckProps']['layerFilter']> }

  /**
   * Layer Props' `views` as one deck `layerFilter`: a layer it names views for draws only in
   * those, every other layer in all. deck calls it per top-level layer and view, so it is a
   * lookup in sets made once; the same function while the lists don't change, so deck doesn't
   * redraw for a new one.
   */
  private layerFilter(deckId: string | undefined): EngineVis['deckProps']['layerFilter'] {
    const doc = this.doc
    if (!doc || !deckId) return null
    const into = (port: string) =>
      doc.edges.filter(e => e.target === deckId && e.targetPort === port)
    // A name means one of the deck's own views: names are unique only within a network, so
    // a node elsewhere may share it. The first of the deck's views wins.
    const views = into('views').flatMap(e => doc.nodes.filter(n => n.id === e.source))
    const viewId = (n: string) =>
      (views.find(v => v.id === n) ?? views.find(v => v.name === n))?.id ?? n
    const viewIds = (names: string) =>
      names
        .split(',')
        .map(n => n.trim())
        .filter(Boolean)
        .map(viewId)
    // Only Layer Props the deck draws: one wired nowhere keeps the layer's id, and would
    // otherwise restrict the same layer wired to the deck directly
    const only: [string, string[]][] = []
    for (const e of into('layers')) {
      const node = doc.nodes.find(n => n.id === e.source)
      if (node?.op !== 'layer-props' || typeof node.params.views !== 'string') continue
      const ids = viewIds(node.params.views)
      if (ids.length === 0) continue
      const out = this.options.host?.runner.output(node.id, e.sourcePort)
      for (const l of Array.isArray(out) ? out : [out]) {
        const id = l && typeof l === 'object' ? (l as { id?: unknown }).id : undefined
        if (typeof id === 'string') only.push([id, ids])
      }
    }
    if (only.length === 0) return null
    const key = JSON.stringify(only)
    if (this.filterFor?.key !== key) {
      const allowed = new Map(only.map(([id, ids]) => [id, new Set(ids)]))
      this.filterFor = {
        key,
        filter: ({ layer, viewport }) => allowed.get(layer.id)?.has(viewport.id) ?? true,
      }
    }
    return this.filterFor.filter
  }

  /**
   * A Mask Extension's `maskId` naming a node (as a user types it, and older projects saved it)
   * as the id of the layer that node draws: planner layers are `<node>:<kind>`, and Layer Props
   * may set its own. An id a drawn layer already has is kept.
   */
  private withMaskLayers(layers: Layer[]): Layer[] {
    const drawn = new Set(layers.map(l => l.id))
    return layers.map(l => {
      const maskId = (l.props as { maskId?: unknown }).maskId
      if (typeof maskId !== 'string' || !maskId || drawn.has(maskId)) return l
      const id = this.drawnLayerIds(maskId).find(i => drawn.has(i))
      return id ? (l.clone({ maskId: id } as never) as Layer) : l
    })
  }

  /** The ids of the layers a node draws: its own, and those of Layer Props nodes wrapping it. */
  private drawnLayerIds(name: string): string[] {
    const doc = this.doc
    const node = doc?.nodes.find(n => n.id === name) ?? doc?.nodes.find(n => n.name === name)
    if (!node || !doc) return []
    const ids: string[] = []
    const seen = new Set<string>()
    const visit = (nodeId: string) => {
      if (seen.has(nodeId)) return
      seen.add(nodeId)
      for (const l of this.built.get(this.lowered?.outputs[nodeId]?.out ?? nodeId) ?? [])
        ids.push(l.id)
      const out = this.options.host?.runner.output(nodeId, 'layer')
      for (const l of Array.isArray(out) ? out : [out]) {
        const id = l && typeof l === 'object' ? (l as { id?: unknown }).id : undefined
        if (typeof id === 'string') ids.push(id)
      }
      for (const e of doc.edges) {
        if (e.source === nodeId && e.targetPort === 'par:layer') visit(e.target)
      }
    }
    visit(node.id)
    return ids
  }

  private asLayer(item: unknown): Layer[] {
    if (!item || typeof item !== 'object') return []
    if ('type' in item && typeof (item as { type: unknown }).type === 'string') {
      return this.options.host ? [this.options.host.layer(item as { type: string })] : []
    }
    // Already a deck layer: a planner layer passed through a host switch, say.
    return [item as Layer]
  }

  private buildPlannerLayers(): void {
    this.built = this.builder.build(
      this.runtime.layers().map(l => ({
        id: l.id,
        kind: l.plan.kind,
        data: l.data,
        bindings: l.plan.plan.layer?.bindings ?? [],
        props: this.withAssetUrls(l.props),
      }))
    )
  }

  // A project file deck would otherwise fetch as the page-relative path `@/plane.png`, and
  // draw nothing. Unread yet, or unreadable, it is no URL at all.
  private withAssetUrls(props: Record<string, ResolvedProp>): Record<string, ResolvedProp> {
    if (!Object.values(props).some(isProjectFile)) return props
    const out = { ...props }
    for (const [k, v] of Object.entries(props)) {
      if (isProjectFile(v)) out[k] = this.assetUrls.get(v)?.url ?? ''
    }
    return out
  }

  /**
   * A project file was written: a layer that names it reads it again, and draws the new
   * bytes, on this refresh.
   */
  assetChanged(name: string): Promise<void> {
    if (!this.assetUrls.has(`@/${name}`)) return Promise.resolve()
    // Between runs, so a run reading the old bytes doesn't put them back
    void this.enqueue(async () => this.forgetAsset(`@/${name}`))
    this.queued = undefined
    // Only a prop changed: nothing in the runtime announces it
    return this.update().then(() => this.emit())
  }

  /** Read the project files planner layer props name, once each, as object URLs. */
  private async loadLayerAssets(): Promise<void> {
    const { readAsset } = this.options
    const named = new Set<string>()
    for (const l of this.runtime.layers()) {
      for (const v of Object.values(l.props)) {
        if (!isProjectFile(v)) continue
        named.add(v)
        if (this.assetUrls.has(v)) continue
        if (!readAsset) {
          this.assetUrls.set(v, { error: 'no project files to read' })
          continue
        }
        try {
          const bytes = await readAsset(v.slice(2))
          this.assetUrls.set(v, { url: assetObjectUrl(v.slice(2), bytes) })
        } catch (error) {
          this.assetUrls.set(v, { error: (error as Error).message })
        }
      }
    }
    // A file no layer names any more gives its bytes back
    for (const name of [...this.assetUrls.keys()]) if (!named.has(name)) this.forgetAsset(name)
  }

  private assetErrors(): { nodeId: string; message: string }[] {
    const errors: { nodeId: string; message: string }[] = []
    for (const l of this.runtime.layers()) {
      for (const v of Object.values(l.props)) {
        const error = isProjectFile(v) ? this.assetUrls.get(v)?.error : undefined
        if (error) errors.push({ nodeId: l.id, message: `Couldn't read ${v}: ${error}` })
      }
    }
    return errors
  }

  private forgetAsset(name: string): void {
    const url = this.assetUrls.get(name)?.url
    // Without the fragment: the store holds the bare URL
    if (url) URL.revokeObjectURL(url.split('#')[0])
    this.assetUrls.delete(name)
  }

  private revokeAssetUrls(): void {
    for (const name of [...this.assetUrls.keys()]) this.forgetAsset(name)
  }

  private lastLightSky?: { key: string; value: ReturnType<typeof lightAndSky> }

  /**
   * The same objects while the deck's sky and light don't change: the editor reapplies them to
   * the map when they change identity, and vis() runs on every frame of playback.
   */
  private lightAndSky(deck: DocNode): ReturnType<typeof lightAndSky> {
    const value = lightAndSky(deck, this.slots)
    const key = JSON.stringify(value)
    if (this.lastLightSky?.key !== key) this.lastLightSky = { key, value }
    return this.lastLightSky.value
  }

  private deckNode(): DocNode | undefined {
    return this.doc?.nodes.find(n => n.op === 'deck' && !n.flags?.bypass)
  }

  /** Run the document again as it is: something outside it a host operator reads changed. */
  refresh(): Promise<void> {
    return this.update()
  }

  /** Run the document as it is when the run starts, after the run under way. */
  private update(): Promise<void> {
    if (!this.lowered) return Promise.resolve()
    this.queued ??= this.enqueue(() => {
      this.queued = undefined
      return this.run()
    })
    return this.queued
  }

  private async run(): Promise<void> {
    if (!this.lowered) return
    const fps = this.doc?.timeline?.fps ?? 30
    const clock: Clock = {
      T: this.time,
      F: Math.round(this.time * fps),
      MX: this.pointer?.x ?? 0,
      MY: this.pointer?.y ?? 0,
    }
    // The first pass reads this document's parameters, not the last run's
    this.slots = parameterValues(this.lowered, clock, this.hostValues()).slots
    // Host operators the planner reads (a geocoder whose location a query binds, a CodeOp
    // whose rows a layer draws) first; the ones that read planner output wait for the second
    // pass.
    await this.runHost(false)
    if (await this.bridgeHostTables()) this.lower()
    await this.runPlanner(clock)
    // A host operator that reads planner output can hand rows back to it (a query into a CodeOp
    // into a layer): what reads those rows runs again. A chain of them takes a pass for each.
    for (let passes = this.doc?.nodes.length ?? 0; passes > 0; passes--) {
      if (!(await this.bridgeHostTables())) break
      this.lower()
      await this.runPlanner(clock)
    }
  }

  /** The planner's run, then the host operators that read what it computed. */
  private async runPlanner(clock: Clock): Promise<void> {
    const lowered = this.lowered
    if (!lowered) return
    const key = structureKey(lowered.graph)
    const structural = key !== this.structure
    if (structural) await this.registerAssets()
    const { values, slots } = parameterValues(lowered, clock, this.hostValues())
    this.slots = slots
    if (structural) {
      this.structure = key
      await this.runtime.setGraph(lowered.graph, values)
    } else {
      await this.runtime.setValues(values)
    }
    await this.runtime.idle()
    await this.loadLayerAssets()
    await this.runHost(true)
    // Host and deck operators that read planner output (a camera fit to the rows) ran
    // just now: values that read them are evaluated again, once
    const again = parameterValues(lowered, clock, this.hostValues())
    this.slots = again.slots
    if (Object.keys(again.values).some(k => !sameValue(again.values[k], values[k]))) {
      await this.runtime.setValues(again.values)
      await this.runtime.idle()
      this.emit()
    }
  }

  /**
   * Rows host operators hand to planner nodes, made DuckDB tables: written once per output
   * (a host operator that did not re-run hands over the same array) as JSON DuckDB reads.
   * True when any query changed, so the document lowers again.
   */
  private async bridgeHostTables(): Promise<boolean> {
    const { host, registerFile } = this.options
    if (!host || !registerFile || !this.doc) return false
    const opOf = (id: string) =>
      OPERATOR_INDEX.get(this.doc?.nodes.find(n => n.id === id)?.op ?? '')
    const isHost = (id: string) => !!opOf(id) && !opOf(id)?.lower
    // Only a planner node's table input reads rows; a deck's layers port takes the host's layers.
    // A port of any type (a Switch's) reads rows when what's wired in is a table.
    const readsRows = (e: {
      source: string
      sourcePort: string
      target: string
      targetPort: string
    }) => {
      const into = opOf(e.target)?.inputs.find(p => p.name === e.targetPort)?.type
      if (into === 'table') return true
      return (
        into === 'any' &&
        opOf(e.source)?.outputs.find(p => p.name === e.sourcePort)?.type === 'table'
      )
    }
    let changed = false
    const live = new Set<string>()
    for (const e of this.doc.edges) {
      if (!isHost(e.source) || isHost(e.target) || !readsRows(e)) continue
      const key = `${e.source}.${e.sourcePort}`
      if (live.has(key)) continue
      live.add(key)
      const value = host.runner.output(e.source, e.sourcePort)
      // Rows become a JSON table; a GeoJSON FeatureCollection a spatial one DuckDB reads with
      // ST_Read, one row per feature with its geometry as `geom`
      const geojson = isFeatureCollection(value)
      if (!Array.isArray(value) && !geojson) {
        if (this.hostTables.delete(key)) changed = true
        continue
      }
      let file = this.tableFiles.get(value)
      if (!file) {
        file = `__host_${++this.tableCount}.${geojson ? 'geojson' : 'json'}`
        const text = geojson
          ? JSON.stringify(value)
          : JSON.stringify((value as unknown[]).map(flatRow))
        await registerFile(file, new TextEncoder().encode(text))
        this.tableFiles.set(value, file)
      }
      const query = geojson
        ? `SELECT * FROM ST_Read('${file}')`
        : `SELECT * FROM read_json_auto('${file}')`
      if (this.hostTables.get(key) !== query) {
        this.hostTables.set(key, query)
        changed = true
      }
    }
    for (const key of [...this.hostTables.keys()]) {
      if (!live.has(key) && this.hostTables.delete(key)) changed = true
    }
    return changed
  }

  /** Host operator outputs as scalar-program keys: `nodeId.out.location.lat`. */
  private hostValues(): { get(key: string): unknown } {
    const runner = this.options.host?.runner
    return {
      get: (key: string) => {
        const at = key.indexOf('.out.')
        if (!runner || at < 0) return undefined
        const [field, ...path] = key.slice(at + 5).split('.')
        let v = runner.output(key.slice(0, at), field)
        for (const p of path) v = (v as Record<string, unknown> | undefined)?.[p]
        return v
      },
    }
  }

  /**
   * Host operators. Before the planner runs, an operator that reads planner output waits
   * (`PENDING`); after it, it gets the layer it reads, or a relation's rows as JS objects.
   */
  private async runHost(afterPlanner: boolean): Promise<void> {
    const host = this.options.host
    if (!host || !this.doc) return
    if (afterPlanner) this.buildPlannerLayers()
    const report = await host.runner.run(this.doc, {
      planner: (nodeId, port) => {
        if (!afterPlanner) return PENDING
        const ir = this.lowered?.outputs[nodeId]?.[port] ?? nodeId
        // Every deck layer the node draws (a stroked polygon's fill and outline), with the
        // extensions wired to it, as the deck would draw it; one layer as itself
        const built = this.built.get(ir)
        if (built?.length) {
          const layers = this.withExtensions(nodeId, built)
          return layers.length === 1 ? layers[0] : layers
        }
        // Features (a GeoJSON file's, a geometry node's) reach a host operator as a
        // FeatureCollection, as Noodles' GeoJSON values were; any other relation as rows
        return this.rowsAt(ir)
      },
      slots: this.slots,
      time: this.time,
      aggregate: (nodeId, port, select) =>
        afterPlanner ? this.aggregate(nodeId, port, select) : PENDING,
    })
    this.hostErrors = report.errors
    if (afterPlanner) this.emit()
  }

  /**
   * A planner node's rows for a host operator: its relation's, or for a node that has none of its
   * own (a filter, an attribute, a file no layer draws), those of its SQL.
   */
  private async rowsAt(nodeId: string): Promise<unknown> {
    const own = this.runtime.program()?.relations.find(r => r.id === nodeId)
    const from = own
      ? { ref: own.ref, shape: own.shape, hash: own.hash }
      : await this.runtime
          .nodeSql(nodeId)
          .then(rows => rows && { ref: `(${rows.sql})`, shape: rows.shape, hash: rows.hash })
    if (!from) return PENDING
    const geo = from.shape.columns.some(c => c.name === 'geom' && /^GEOMETRY/i.test(c.duckType))
    return geo ? this.featuresOf(from) : this.rowsOf(from)
  }

  private readonly aggregates = new Map<string, Promise<Record<string, unknown> | undefined>>()

  /**
   * One row of SQL over a planner node's rows, read once per state of those rows and query:
   * the statistic a deck operator needs (a camera fit's bounds), not the rows themselves.
   */
  private aggregate(
    nodeId: string,
    port: string,
    select: (shape: RelationShape) => string
  ): Promise<Record<string, unknown> | undefined> | typeof PENDING {
    const ir = this.lowered?.outputs[nodeId]?.[port] ?? nodeId
    return this.runtime.nodeSql(ir).then(rows => {
      if (!rows) return undefined
      const sql = `SELECT ${select(rows.shape)} FROM (${rows.sql})`
      const key = `${rows.hash}\n${sql}`
      let row = this.aggregates.get(key)
      if (!row) {
        if (this.aggregates.size > 64) this.aggregates.clear()
        row = this.runtime.query(sql).then(result => result[0])
        this.aggregates.set(key, row)
        row.catch(() => this.aggregates.delete(key))
      }
      return row
    })
  }

  private readonly features = new Map<string, Promise<GeoJSON.FeatureCollection>>()

  /** A features relation as GeoJSON, read once per relation hash. */
  private featuresOf(rel: Readable): Promise<GeoJSON.FeatureCollection> {
    let fc = this.features.get(rel.hash)
    if (!fc) {
      fc = this.runtime
        .query(`SELECT ST_AsGeoJSON(geom) AS __geometry, * EXCLUDE (geom) FROM ${rel.ref}`)
        .then(rows => ({
          type: 'FeatureCollection' as const,
          features: rows.map(({ __geometry, ...properties }) => ({
            type: 'Feature' as const,
            geometry: __geometry ? JSON.parse(String(__geometry)) : null,
            properties,
          })),
        }))
      this.features.set(rel.hash, fc)
      fc.catch(() => this.features.delete(rel.hash))
    }
    return fc
  }

  private readonly rows = new Map<string, Promise<unknown[]>>()
  private readonly loadedRows = new Map<string, unknown[]>()

  /**
   * A planner node's rows if they have been read, for code that needs them now (`op()`):
   * undefined the first time, which starts the read.
   */
  peekRows(nodeId: string, port = 'out'): unknown[] | undefined {
    const ir = this.lowered?.outputs[nodeId]?.[port]
    const rel = ir ? this.runtime.program()?.relations.find(r => r.id === ir) : undefined
    if (!rel) return undefined
    const loaded = this.loadedRows.get(rel.hash)
    if (loaded) return loaded
    void this.rowsOf(rel)
      .then(rows => this.loadedRows.set(rel.hash, rows))
      .catch(() => undefined)
    return undefined
  }

  /**
   * A relation's rows for a host operator that needs JS objects. Read once per relation hash,
   * so an unchanged relation is not read again; DuckDB's BIGINTs become numbers, as the rows
   * Noodles operators were written for had.
   */
  private rowsOf(rel: Readable): Promise<unknown[]> {
    let rows = this.rows.get(rel.hash)
    if (!rows) {
      rows = this.runtime.relationRows(rel.ref, rel.shape.vectors).then(jsRows)
      this.rows.set(rel.hash, rows)
      rows.catch(() => this.rows.delete(rel.hash))
    }
    return rows
  }

  /**
   * Files a compile reads, made readable by DuckDB first: project assets under their `@/` name,
   * and spatial files (GeoJSON...) under their URL, since DuckDB spatial's ST_Read reads files
   * DuckDB-Wasm holds rather than fetching them itself.
   */
  private async registerAssets(): Promise<void> {
    const { readAsset, registerFile } = this.options
    if (!registerFile) return
    const fetchBytes =
      this.options.fetchBytes ??
      (async (url: string) => {
        const res = await fetch(url)
        if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status} ${res.statusText}`)
        return new Uint8Array(await res.arrayBuffer())
      })
    for (const n of this.doc?.nodes ?? []) {
      // A query names project files as string literals: read_parquet('@/buildings.parquet')
      const urls =
        n.op === 'sql'
          ? [...String(n.params.query ?? '').matchAll(/'(@\/[^']+)'/g)].map(m => m[1])
          : ['file', 'geojson', 'code'].includes(n.op)
            ? [String(n.params.url ?? '')]
            : []
      for (const url of urls) {
        if (!url || this.registered.has(url)) continue
        const read = url.startsWith('@/')
          ? readAsset && ((u: string) => readAsset(u.slice(2)))
          : n.op === 'geojson' || n.op === 'code'
            ? fetchBytes
            : undefined
        if (!read) continue
        await registerFile(url, await read(url))
        this.registered.add(url)
        // GDAL reads a shapefile's index, attributes, projection and encoding from files beside
        // it, which DuckDB-Wasm must hold too. A shapefile can go without all but its index.
        if (!/\.shp$/i.test(url)) continue
        for (const ext of ['.shx', '.dbf', '.prj', '.cpg']) {
          const sidecar = url.replace(/\.shp$/i, ext)
          if (this.registered.has(sidecar)) continue
          try {
            await registerFile(sidecar, await read(sidecar))
          } catch {
            // Missing: GDAL reports a missing index, and loads without the rest
          }
          this.registered.add(sidecar)
        }
      }
    }
  }

  // The deck's own style with its Style changes, once fetched: the base style draws until then.
  // A fetch that failed says so on the deck and is tried again a few seconds later.
  private changedStyle?: ChangedStyle

  private styleWithChanges(deck: DocNode): string | Record<string, unknown> | undefined {
    const base = styleOf(deck)
    const changes = parseStyleChanges(deck.params.styleOverrides)
    if (!base || !changes) {
      this.changedStyle = undefined
      return base
    }
    const key = `${typeof base === 'string' ? base : JSON.stringify(base)}\n${JSON.stringify(changes)}`
    const last = this.changedStyle?.key === key ? this.changedStyle : undefined
    const retry = last?.failedAt !== undefined && Date.now() - last.failedAt > STYLE_RETRY_MS
    if (!last || retry) {
      const pending: ChangedStyle = { key, deck: deck.id, error: last?.error }
      this.changedStyle = pending
      styleWithChanges(base, changes)
        .then(style => {
          if (this.changedStyle !== pending) return
          pending.style = style
          pending.error = undefined
          this.emit()
        })
        .catch((err: Error) => {
          if (this.changedStyle !== pending) return
          pending.error = `Style changes not applied: ${err.message}`
          pending.failedAt = Date.now()
          this.emit()
          // Drawing again is what tries again
          setTimeout(() => this.changedStyle === pending && this.emit(), STYLE_RETRY_MS + 50)
        })
    }
    return this.changedStyle?.style ?? base
  }

  private emit(report?: UpdateReport): void {
    if (this.listeners.size === 0) return
    const vis = this.vis()
    for (const l of this.listeners) l(vis, report)
  }
}

// A deck's map style: a style URL, style JSON pasted in (or a raster basemap from the gallery),
// or a named basemap. JSON parses once per text, so the map keeps one style object and doesn't
// re-diff it every frame.
const parsedStyles = new Map<string, Record<string, unknown> | undefined>()

function styleOf(deck: DocNode): string | Record<string, unknown> | undefined {
  const text = String(deck.params.mapStyle ?? '').trim()
  if (text.startsWith('{')) {
    if (!parsedStyles.has(text)) {
      let style: Record<string, unknown> | undefined
      try {
        style = JSON.parse(text)
      } catch {
        style = undefined
      }
      if (parsedStyles.size > 16) parsedStyles.clear()
      parsedStyles.set(text, style)
    }
    return parsedStyles.get(text)
  }
  if (text) return text
  const named = String(deck.params.basemap ?? 'dark-matter')
  return named in BASEMAPS ? BASEMAPS[named] : named
}

// NaN is NaN: a value that is still missing has not changed
const sameValue = (a: unknown, b: unknown) => Object.is(a, b) || a === b

const isProjectFile = (v: unknown): v is string => typeof v === 'string' && v.startsWith('@/')

const ASSET_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  json: 'application/json',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
}

/**
 * An object URL of a project file's bytes, typed by its extension. The file name rides along
 * as the fragment, which a fetch ignores, so a loader picked by extension (a `.ply` mesh)
 * still sees it.
 */
function assetObjectUrl(name: string, bytes: Uint8Array): string {
  const ext = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''
  const blob = new Blob([bytes as BlobPart], {
    type: ASSET_TYPES[ext] ?? 'application/octet-stream',
  })
  return `${URL.createObjectURL(blob)}#${encodeURIComponent(name.split('/').pop() ?? name)}`
}

/** A color param (an [r, g, b] list, or a CSS color) as the CSS color MapLibre takes. */
function cssColor(v: unknown, fallback: string): string {
  if (Array.isArray(v) && v.length >= 3) return `rgb(${v[0]}, ${v[1]}, ${v[2]})`
  return typeof v === 'string' && v ? v : fallback
}

/**
 * The deck's Sky and Light as the map's: only those switched on, so a style's own sky and
 * light stay when they are off (#884).
 */
export function lightAndSky(
  deck: DocNode,
  slots?: ReadonlyMap<string, unknown>
): { sky?: BasemapSky; light?: BasemapLight } {
  const defaults = OPERATOR_INDEX.get('deck')?.params ?? []
  // A param's value at the playhead (a keyframe, an expression), else its literal or default
  const param = (name: string) =>
    slots?.get(`${deck.id}.${name}`) ??
    deck.params[name] ??
    defaults.find(p => p.name === name)?.default
  const on = (name: string) => param(name) === true || param(name) === 1
  const number = (name: string) => Number(param(name))
  return {
    ...(on('sky')
      ? {
          sky: {
            enabled: true,
            skyColor: cssColor(param('skyColor'), '#88c6fc'),
            horizonColor: cssColor(param('horizonColor'), '#ffffff'),
            skyHorizonBlend: number('skyHorizonBlend'),
            atmosphereBlend: number('atmosphereBlend'),
          },
        }
      : {}),
    ...(on('light')
      ? {
          light: {
            anchor: param('lightAnchor') === 'map' ? 'map' : 'viewport',
            azimuthal: number('lightAzimuthal'),
            polar: number('lightPolar'),
          },
        }
      : {}),
  }
}
