// Deck operators: what a deck draws that has no rows. Views, view states, widgets, layer
// extensions, and layers deck loads itself (an image, tiles, a 3D tileset), each a planner
// operator defined by its parameters and built by the engine on the main thread into the
// description deck takes: `{ type: 'OrbitView', id, ...props }`. They replace the Noodles
// operator classes of the same name, keeping their parameter names, so a document's values
// carry over as they are.

import { fitBounds } from '@math.gl/geospatial/web-mercator'
import {
  type OpDef,
  type ParamDef,
  type PortType,
  parseExpr,
  quoteIdent,
  type RelShape,
  registerOperator,
  toSql,
} from '@noodles.gl/planner'
import * as d3 from 'd3'
import type { KeyType } from '../noodles/keys-store'
import { styleWithChanges } from './map-style'
import { registerValueOperators } from './value-ops'

export interface DeckOp {
  def: OpDef
  // The Noodles operator it replaces
  noodles: string
  // Parameters that take several edges, in order: a layer's extensions
  lists?: string[]
  build: (p: Record<string, unknown>, id: string, env: BuildEnv) => unknown | Promise<unknown>
  // A statistic of the table wired into `param`, computed in DuckDB so only its one row
  // reaches the main thread: the parameter's value is that row
  aggregate?: { param: string; select: (p: Record<string, unknown>, shape: RelShape) => string }
  // Rebuilt when the render surface resizes, which `env.surface` holds
  surface?: boolean
  // API keys `build` reads: rebuilt when the key it would get changes
  usesKeys?: KeyType[]
  // `build` returns a value per output port, not the first port's value
  ports?: boolean
}

export interface BuildEnv {
  surface: { width: number; height: number }
}

const label = (name: string) => name.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase())

type Extra = Partial<ParamDef>
const num = (name: string, value: number, extra: Extra = {}): ParamDef => ({
  name,
  label: label(name),
  kind: 'float',
  default: value,
  port: true,
  ...extra,
})
const toggle = (name: string, value: boolean): ParamDef => ({
  name,
  label: label(name),
  kind: 'toggle',
  default: value,
})
const menu = (name: string, value: string, options: string[]): ParamDef => ({
  name,
  label: label(name),
  kind: 'menu',
  default: value,
  options: options.map(o => ({ value: o, label: o })),
})
const text = (name: string, value: string): ParamDef => ({
  name,
  label: label(name),
  kind: 'string',
  default: value,
})
const url = (name: string, value = ''): ParamDef => ({
  name,
  label: label(name),
  kind: 'url',
  default: value,
})
const color = (name: string, value: string): ParamDef => ({
  name,
  label: label(name),
  kind: 'color',
  default: value,
})
// A value the Noodles field's own widget edits (a bounding box, a view state), and that another
// operator may supply
const field = (noodles: string, name: string, value: unknown, port = false): ParamDef => ({
  name,
  label: label(name),
  kind: 'field',
  default: value as ParamDef['default'],
  field: { op: noodles, input: name },
  ...(port ? { port: true, portType: 'value' as PortType } : {}),
})

const PLACEMENTS = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

// A JSON object written as text or kept as one; anything else is no props
function jsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string' || !value.trim()) return {}
  const parsed = JSON.parse(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Additional props must be a JSON object')
  }
  return parsed
}

// A built deck layer is cloned with the props; a layer description (`{ type, ...props }`) a
// host operator made takes them as more props
function withLayerProps(layer: unknown, props: Record<string, unknown>): unknown {
  // A node that draws more than one deck layer (a stroked polygon's fill and outline)
  if (Array.isArray(layer)) return layer.map(l => withLayerProps(l, props))
  if (!layer || typeof layer !== 'object') return layer
  const clone = (layer as { clone?: (p: Record<string, unknown>) => unknown }).clone
  if (typeof clone === 'function') return clone.call(layer, props)
  return { ...(layer as Record<string, unknown>), ...props }
}

// #rrggbb or #rrggbbaa as deck's [r, g, b, a]
function rgba(hex: unknown): number[] | undefined {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) return undefined
  const n = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16)
  return [n(1), n(3), n(5), hex.length === 9 ? n(7) : 255]
}

interface ExtensionValue {
  extension: { type: string; [k: string]: unknown }
  props: Record<string, unknown>
}

// A layer description: its extensions as POJOs (instantiated later, as Noodles did) with their
// props merged into the layer's own
function layerOf(type: string, id: string, p: Record<string, unknown>): Record<string, unknown> {
  const { extensions, ...props } = p
  const list = ((extensions as (ExtensionValue | null)[] | undefined) ?? []).filter(
    (e): e is ExtensionValue => !!e
  )
  const layer: Record<string, unknown> = { ...props, type, id }
  if (list.length) {
    layer.extensions = list.map(e => e.extension)
    for (const e of list) Object.assign(layer, e.props)
  }
  return layer
}

const layerBase = (noodles: string): ParamDef[] => [
  toggle('visible', true),
  num('opacity', 1, { min: 0, max: 1, step: 0.01 }),
  field(noodles, 'parameters', { depthTest: true }),
  field(noodles, 'extensions', [], true),
]

const viewBase = (noodles: string): ParamDef[] => [
  num('x', 0, { step: 0.1 }),
  num('y', 0, { step: 0.1 }),
  text('width', '100%'),
  text('height', '100%'),
  field(noodles, 'padding', { top: 0, right: 0, bottom: 0, left: 0 }),
  toggle('clear', false),
  color('clearColor', '#00000000'),
  field(noodles, 'parameters', {}),
]

const viewOp = (
  type: string,
  noodles: string,
  deckType: string,
  description: string,
  params: ParamDef[],
  viewState: Record<string, unknown>,
  build?: DeckOp['build']
): DeckOp => ({
  noodles,
  def: {
    type,
    label: deckType.replace(/View$/, ' View'),
    category: 'output',
    description,
    inputs: [],
    outputs: [{ name: 'view', type: 'value', shape: 'view' }],
    params: [...viewBase(noodles), ...params, field(noodles, 'viewState', viewState, true)],
  },
  // deck clears a view only to an [r, g, b, a] clearColor, not to the param's hex string.
  // A transparent one is left out: deck clears to `clearColor[3] || 255`, so alpha 0 would
  // clear opaque, while with none it clears to its own transparent [0, 0, 0, 0] (#892).
  build: (p, id, env) => {
    const { clearColor: hex, ...rest } = p
    const clearColor = rgba(hex) ?? hex
    const transparent = Array.isArray(clearColor) && clearColor[3] === 0
    const props = transparent ? rest : { ...rest, clearColor }
    return build ? build(props, id, env) : { type: deckType, id, ...props }
  },
})

const widgetOp = (
  type: string,
  noodles: string,
  deckType: string,
  title: string,
  description: string,
  placement: string,
  params: ParamDef[] = []
): DeckOp => ({
  noodles,
  def: {
    type,
    label: title,
    category: 'output',
    description,
    inputs: [],
    outputs: [{ name: 'widget', type: 'value', shape: 'widget' }],
    params: [menu('placement', placement, PLACEMENTS), ...params, text('viewId', '')],
  },
  build: (p, id) => {
    const { viewId, ...rest } = p
    return { id, type: deckType, ...rest, ...(viewId ? { viewId } : {}) }
  },
})

const extensionOp = (
  type: string,
  noodles: string,
  title: string,
  description: string,
  params: ParamDef[],
  build: (p: Record<string, unknown>) => ExtensionValue
): DeckOp => ({
  noodles,
  def: {
    type,
    label: title,
    category: 'output',
    description,
    inputs: [],
    outputs: [{ name: 'extension', type: 'value', shape: 'extension' }],
    params,
  },
  build,
})

const layerOp = (
  type: string,
  noodles: string,
  title: string,
  description: string,
  params: ParamDef[],
  build: DeckOp['build']
): DeckOp => ({
  noodles,
  lists: ['extensions'],
  def: {
    type,
    label: title,
    category: 'layer',
    description,
    inputs: [],
    outputs: [{ name: 'layer', type: 'layer' }],
    params: [...params, ...layerBase(noodles)],
  },
  build,
})

// A Bbox field's value as deck's flat [west, south, east, north]
function flatBounds(b: unknown): number[] {
  if (Array.isArray(b) && b.length === 4 && b.every(v => typeof v === 'number')) return b
  const [sw, ne] = Array.isArray(b)
    ? b
    : [(b as { southwest?: unknown })?.southwest, (b as { northeast?: unknown })?.northeast]
  const point = (v: unknown): number[] =>
    Array.isArray(v) ? v : [(v as { lng: number }).lng, (v as { lat: number }).lat]
  if (!sw || !ne)
    throw new Error(`Bounds must be [[west, south], [east, north]], got ${JSON.stringify(b)}`)
  return [...point(sw), ...point(ne)]
}

const ramps = d3 as unknown as Record<string, ((t: number) => string) | undefined>

// SQL for the west, east, south and north of a position over a relation's rows: a geometry
// column, a vector stored as components, or an expression such as `[lng, lat]`
// Where rows are, when Fit Bounds isn't told: a geometry, a position vector, longitude and
// latitude columns by their usual names, or any two-component vector
export function autoPosition(shape: RelShape): string {
  const geometry = shape.columns.find(c => /^GEOMETRY/i.test(c.duckType))
  if (geometry) return geometry.name
  if (shape.vectors.some(v => v.name === 'position')) return 'position'
  const named = (re: RegExp) => shape.columns.find(c => re.test(c.name))?.name
  const x = named(/^(lng|lon|long|longitude)$/i)
  const y = named(/^(lat|latitude)$/i)
  if (x && y) return `[${x}, ${y}]`
  const pair = shape.vectors.find(v => v.width === 2)
  if (pair) return pair.name
  throw new Error(
    'Set Position: the rows have no geometry, position, or longitude and latitude columns'
  )
}

export function boundsSelect(position: string, shape: RelShape): string {
  // Doubles: a DECIMAL column would come back as something other than a number
  const span = (x: string, y: string) => {
    const [dx, dy] = [x, y].map(c => `CAST(${c} AS DOUBLE)`)
    return `min(${dx}) AS west, max(${dx}) AS east, min(${dy}) AS south, max(${dy}) AS north`
  }
  const name = position.trim() || autoPosition(shape)
  const column = shape.columns.find(c => c.name === name)
  if (column && /^GEOMETRY/i.test(column.duckType)) {
    const g = quoteIdent(name)
    return `min(ST_XMin(${g})) AS west, max(ST_XMax(${g})) AS east, min(ST_YMin(${g})) AS south, max(ST_YMax(${g})) AS north`
  }
  if (shape.vectors.some(v => v.name === name)) {
    return span(quoteIdent(`${name}_0`), quoteIdent(`${name}_1`))
  }
  const tree = parseExpr(name)
  // `[lng, lat]`: each component; a list column: its first two items
  if (tree.kind === 'vec') {
    const [x, y] = tree.components.map(c => `(${toSql(c).code})`)
    return span(x, y)
  }
  const code = `(${toSql(tree).code})`
  return span(`${code}[1]`, `${code}[2]`)
}

// The camera that fits the bounds a row of `boundsSelect` holds into the render surface
export function fitRow(
  row: Record<string, unknown> | undefined,
  padding: number,
  surface: { width: number; height: number }
) {
  const n = (k: string, fallback: number) => {
    const v = Number(row?.[k])
    return row?.[k] === null || row?.[k] === undefined || !Number.isFinite(v) ? fallback : v
  }
  // No rows: the whole world
  const bounds: [[number, number], [number, number]] = [
    [n('west', -180), n('south', -85)],
    [n('east', 180), n('north', 85)],
  ]
  const { longitude, latitude, zoom } = fitBounds({
    bounds,
    width: surface.width,
    height: surface.height,
    padding: Math.max(0, Math.min(padding, surface.width / 2 - 1, surface.height / 2 - 1)),
  })
  return {
    bounds,
    longitude,
    latitude,
    zoom,
    viewState: { longitude, latitude, zoom },
  }
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isPoint = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length >= 2 && finite(v[0]) && finite(v[1])

/**
 * What a camera port reads, as camera fields: a camera's own, a point as its center
 * (`{ lng, lat }`, `[lng, lat]`, a GeoJSON Point), or bounds `[[west, south], [east, north]]` as
 * the camera that fits them into the render surface. Anything else sets nothing.
 */
export function asCamera(
  v: unknown,
  surface: { width: number; height: number }
): Record<string, unknown> {
  if (Array.isArray(v)) {
    if (v.length === 2 && isPoint(v[0]) && isPoint(v[1])) {
      const [[w, s], [e, n]] = v as number[][]
      const { longitude, latitude, zoom } = fitBounds({
        bounds: [
          [w, s],
          [e, n],
        ],
        width: Math.max(surface.width, 1),
        height: Math.max(surface.height, 1),
      })
      return { longitude, latitude, zoom }
    }
    return isPoint(v) ? { longitude: v[0], latitude: v[1] } : {}
  }
  if (!v || typeof v !== 'object') return {}
  const o = v as Record<string, unknown>
  const point = (o.geometry as { coordinates?: unknown } | undefined)?.coordinates ?? o.coordinates
  if (isPoint(point)) return { longitude: point[0], latitude: point[1] }
  if (finite(o.lng) && finite(o.lat)) {
    const { lng, lat, ...rest } = o
    return { ...rest, longitude: lng, latitude: lat }
  }
  return o
}

// A wired-only parameter: the pane shows where it comes from
const wired = (name: string, portType: PortType, extra: Extra = {}): ParamDef => ({
  name,
  label: label(name),
  kind: 'field',
  default: null as unknown as ParamDef['default'],
  port: true,
  portType,
  field: { wired: portType },
  ...extra,
})

export const DECK_OPS: DeckOp[] = [
  // --- values ---------------------------------------------------------------------------
  {
    noodles: 'BoundingBoxOp',
    def: {
      type: 'fit-bounds',
      label: 'Fit Bounds',
      category: 'output',
      description:
        'The camera that fits rows into the render surface: wire its view state or its bounds into the deck or a View State. The bounds are computed in DuckDB.',
      inputs: [],
      outputs: [
        { name: 'viewState', type: 'value', shape: 'viewState' },
        { name: 'longitude', type: 'number' },
        { name: 'latitude', type: 'number' },
        { name: 'zoom', type: 'number' },
        { name: 'bounds', type: 'value', shape: 'bounds' },
      ],
      params: [
        wired('data', 'table'),
        {
          name: 'position',
          label: 'Position',
          kind: 'expr',
          default: '',
          help: 'A position column, a geometry column, or an expression such as [lng, lat]. Empty: a geometry, a position, or longitude and latitude columns, whichever the rows have.',
        },
        num('padding', 0, { min: 0, max: 1000, step: 1 }),
      ],
    },
    aggregate: { param: 'data', select: (p, shape) => boundsSelect(String(p.position), shape) },
    surface: true,
    ports: true,
    build: (p, _id, env) =>
      fitRow(p.data as Record<string, unknown> | undefined, Number(p.padding) || 0, env.surface),
  },
  {
    noodles: 'MergeOp',
    def: {
      type: 'merge',
      label: 'Merge',
      category: 'output',
      description:
        'One object from several, later ones winning, as Object.assign does: view states, layer props.',
      inputs: [],
      outputs: [{ name: 'object', type: 'value' }],
      params: [wired('objects', 'value')],
    },
    lists: ['objects'],
    build: p =>
      Object.assign(
        {},
        ...((p.objects as unknown[] | undefined) ?? []).filter(o => o && typeof o === 'object')
      ),
  },
  {
    noodles: 'LayerPropsOp',
    def: {
      type: 'layer-props',
      label: 'Layer Props',
      category: 'output',
      description:
        'Props added to a layer: operation "mask" for a mask layer, beforeId to draw under a MapLibre layer, views to draw only in some views, or any others as JSON.',
      inputs: [],
      outputs: [{ name: 'layer', type: 'layer' }],
      params: [
        wired('layer', 'layer'),
        menu('operation', '', ['', 'draw', 'mask', 'terrain']),
        text('beforeId', ''),
        {
          ...text('views', ''),
          help: 'The views this layer draws in, by name, separated by commas. Empty draws in all.',
        },
        {
          name: 'additionalProps',
          label: 'Additional props',
          kind: 'code',
          language: 'js',
          default: '{}',
          help: 'A JSON object of deck props, or a wired object (functions such as onHover).',
          port: true,
          portType: 'value',
        },
      ],
    },
    build: p =>
      withLayerProps(p.layer, {
        ...(p.operation ? { operation: p.operation } : {}),
        ...(p.beforeId ? { beforeId: p.beforeId } : {}),
        ...jsonObject(p.additionalProps),
      }),
  },

  // --- views ---------------------------------------------------------------------------
  viewOp(
    'map-view',
    'MapViewOp',
    'MapView',
    'A deck.gl map view.',
    [
      toggle('orthographic', false),
      num('fovy', 40, { min: 0.1, max: 179.9, step: 0.1 }),
      toggle('repeat', false),
      num('nearZMultiplier', 0.1, { min: 0, step: 0.1 }),
      num('farZMultiplier', 1.01, { min: 0, step: 0.1 }),
    ],
    { latitude: 40.7128, longitude: -74.006, zoom: 12, bearing: 0, pitch: 0, position: [0, 0, 0] },
    (p, id) => ({
      type: 'MapView',
      id,
      ...p,
      viewState: { ...(p.viewState as object), maxPitch: 90 },
    })
  ),
  viewOp(
    'globe-view',
    'GlobeViewOp',
    'GlobeView',
    'A deck.gl globe view.',
    [
      num('altitude', 1.5, { step: 0.1 }),
      num('nearZMultiplier', 0.1, { min: 0, step: 0.1 }),
      num('farZMultiplier', 1.01, { min: 0, step: 0.1 }),
      // Degrees per mesh cell for flat features drawn on the globe: smaller is more detailed
      num('resolution', 10, { min: 1, max: 90, step: 1 }),
    ],
    { latitude: 40.7128, longitude: -74.006, zoom: 12, bearing: 0, pitch: 0 },
    // deck counts cells around the globe; the parameter is a cell's size in degrees
    ({ resolution, ...p }, id) => ({
      type: 'GlobeView',
      id,
      ...p,
      resolution: 360 / (Number(resolution) || 10),
    })
  ),
  viewOp(
    'orbit-view',
    'OrbitViewOp',
    'OrbitView',
    'A deck.gl orbit view.',
    [
      toggle('orthographic', false),
      // deck.gl's OrbitView orbits Y or Z only
      menu('orbitAxis', 'Z', ['Y', 'Z']),
      num('near', 0.1, { min: 0, step: 0.1 }),
      num('far', 100000, { min: 0, step: 0.1 }),
      num('fovy', 40, { min: 0.1, max: 179.9, step: 0.1 }),
    ],
    { target: [0, 0, 0], rotationOrbit: 0, rotationX: 0, zoom: 1 }
  ),
  viewOp(
    'orthographic-view',
    'OrthographicViewOp',
    'OrthographicView',
    'A deck.gl orthographic view.',
    [
      num('near', 0.1, { min: 0, step: 0.1 }),
      num('far', 100000, { min: 0, step: 0.1 }),
      toggle('flipY', false),
    ],
    { target: [0, 0, 0], zoom: 0 }
  ),
  viewOp(
    'first-person-view',
    'FirstPersonViewOp',
    'FirstPersonView',
    'A deck.gl first person view.',
    [
      toggle('orthographic', false),
      num('near', 0.1, { min: 0, step: 0.1 }),
      num('far', 100000, { min: 0, step: 0.1 }),
      num('fovy', 40, { min: 0.1, max: 179.9, step: 0.1 }),
    ],
    { latitude: 40.7128, longitude: -74.006, position: [0, 0, 0], bearing: 0, pitch: 0 }
  ),
  {
    noodles: 'MapViewStateOp',
    def: {
      type: 'view-state',
      label: 'View State',
      category: 'output',
      description:
        "A camera: longitude, latitude, zoom, pitch and bearing, which numbers can drive. A camera, point or bounds wired into From sets the fields it has, and the rest are this node's.",
      inputs: [],
      outputs: [{ name: 'viewState', type: 'value', shape: 'viewState' }],
      params: [
        wired('from', 'value', { portShape: 'viewState' }),
        num('longitude', -74.006, { min: -180, max: 180, step: 0.001 }),
        num('latitude', 40.7128, { min: -90, max: 90, step: 0.001 }),
        num('zoom', 12, { min: 0, max: 24, step: 0.1 }),
        num('pitch', 0, { min: 0, max: 85, step: 0.1 }),
        num('bearing', 0, { step: 0.1 }),
      ],
    },
    surface: true,
    build: (p, _id, env) => ({
      longitude: p.longitude,
      latitude: p.latitude,
      zoom: p.zoom,
      pitch: p.pitch,
      bearing: p.bearing,
      ...asCamera(p.from, env.surface),
    }),
  },

  {
    noodles: 'SwitchOp',
    def: {
      type: 'switch-value',
      label: 'Switch Value',
      category: 'output',
      description:
        'One of several values, chosen by Index: a camera from several View States wired into the deck, say. Keyframe Index to cut between cameras; with Blend, a decimal Index blends the two either side, so keyframing it flies from one camera to the next.',
      inputs: [],
      outputs: [{ name: 'value', type: 'value' }],
      params: [
        wired('values', 'value'),
        num('index', 0, { min: 0, step: 1, help: 'Which value, counting from 0 in wiring order' }),
        toggle('blend', false),
      ],
    },
    lists: ['values'],
    build: p => switchValue((p.values as unknown[] | undefined) ?? [], Number(p.index), !!p.blend),
  },

  // --- widgets -------------------------------------------------------------------------
  widgetOp(
    'compass-widget',
    'CompassWidgetOp',
    'CompassWidget',
    'Compass Widget',
    'Compass and bearing reset widget',
    'top-right'
  ),
  widgetOp(
    'fps-widget',
    'FpsWidgetOp',
    '_StatsWidget',
    'FPS Widget',
    'Display frames per second (FPS) and rendering stats widget',
    'top-left'
  ),
  widgetOp(
    'fullscreen-widget',
    'FullscreenWidgetOp',
    'FullscreenWidget',
    'Fullscreen Widget',
    'Enter/exit fullscreen widget',
    'top-right'
  ),
  widgetOp(
    'scale-widget',
    'ScaleWidgetOp',
    '_ScaleWidget',
    'Scale Widget',
    'Display a map distance scale widget',
    'bottom-left'
  ),
  widgetOp(
    'screenshot-widget',
    'ScreenshotWidgetOp',
    'ScreenshotWidget',
    'Screenshot Widget',
    'Download current frame as PNG widget',
    'top-right'
  ),
  widgetOp(
    'zoom-widget',
    'ZoomWidgetOp',
    'ZoomWidget',
    'Zoom Widget',
    'Zoom in/out buttons widget',
    'top-right',
    [num('zoomStep', 1, { min: 0, step: 0.1 })]
  ),
  {
    noodles: 'BitmapOverlayWidgetOp',
    def: {
      type: 'bitmap-overlay-widget',
      label: 'Bitmap Overlay',
      category: 'output',
      description: 'Display a bitmap image as a screen-space overlay',
      inputs: [],
      outputs: [{ name: 'widget', type: 'value', shape: 'widget' }],
      params: [
        url('image'),
        menu('placement', 'top-right', [...PLACEMENTS, 'fill']),
        num('width', 200, { min: 1, max: 2000, step: 1 }),
        num('height', 200, { min: 1, max: 2000, step: 1 }),
        num('opacity', 1, { min: 0, max: 1, step: 0.01 }),
        num('scale', 1, { min: 0.25, max: 4, step: 0.25 }),
        num('offsetX', 0, { min: -2000, max: 2000, step: 1 }),
        num('offsetY', 0, { min: -2000, max: 2000, step: 1 }),
        text('viewId', ''),
      ],
    },
    // A `@/` image is resolved to a URL with the layers' project assets
    build: (p, id) => {
      const { viewId, ...rest } = p
      return { id, type: 'BitmapOverlay', ...rest, ...(viewId ? { viewId } : {}) }
    },
  },
  {
    noodles: 'LegendWidgetOp',
    def: {
      type: 'legend-widget',
      label: 'Legend Widget',
      category: 'output',
      description: 'Display a color scale legend overlay on the visualization',
      inputs: [],
      outputs: [{ name: 'widget', type: 'value', shape: 'widget' }],
      params: [
        text('colorScheme', 'viridis'),
        text('label', ''),
        num('minValue', 0, { step: 0.1 }),
        num('maxValue', 1, { step: 0.1 }),
        menu('placement', 'bottom-right', PLACEMENTS),
        num('steps', 12, { min: 2, max: 32, step: 1 }),
        num('scale', 1, { min: 0.25, max: 4, step: 0.25 }),
      ],
    },
    build: (p, id) => {
      // A d3 scheme by name, as ColorRamp's colorScheme names them: viridis is interpolateViridis
      const scheme = String(p.colorScheme ?? 'viridis')
      const interpolate = ramps[`interpolate${scheme[0]?.toUpperCase()}${scheme.slice(1)}`]
      if (!interpolate) throw new Error(`Unknown color scheme '${scheme}'`)
      const steps = Math.max(2, Math.round(Number(p.steps) || 12))
      const { colorScheme: _, steps: __, ...rest } = p
      return {
        id,
        type: 'LegendWidget',
        ...rest,
        colorStops: Array.from({ length: steps }, (_, i) => interpolate(i / (steps - 1))),
      }
    },
  },

  // --- extensions ----------------------------------------------------------------------
  extensionOp(
    'brightness-contrast',
    'BrightnessContrastExtensionOp',
    'Brightness / Contrast',
    'Adjust brightness and contrast of a layer',
    [
      num('brightness', 0, { min: -1, max: 1, step: 0.01 }),
      num('contrast', 0, { min: -1, max: 1, step: 0.01 }),
    ],
    p => ({ extension: { type: 'BrightnessContrastExtension' }, props: { brightnessContrast: p } })
  ),
  extensionOp(
    'hue-saturation',
    'HueSaturationExtensionOp',
    'Hue / Saturation',
    'Adjust hue and saturation of a layer',
    [
      num('hue', 0, { min: -1, max: 1, step: 0.01 }),
      num('saturation', 0, { min: -1, max: 1, step: 0.01 }),
    ],
    p => ({ extension: { type: 'HueSaturationExtension' }, props: { hueSaturation: p } })
  ),
  extensionOp(
    'vibrance',
    'VibranceExtensionOp',
    'Vibrance',
    'Adjust vibrance of a layer',
    [num('amount', 0, { min: -1, max: 1, step: 0.01 })],
    p => ({ extension: { type: 'VibranceExtension' }, props: { vibrance: p } })
  ),
  extensionOp(
    'clip-extension',
    'ClipExtensionOp',
    'Clip Extension',
    'Clip layers by a rectangular bounds',
    [toggle('clipByInstance', false), field('ClipExtensionOp', 'clipBounds', [0, 0, 1, 1])],
    p => ({
      extension: { type: 'ClipExtension', clipByInstance: p.clipByInstance },
      props: { clipBounds: p.clipBounds },
    })
  ),
  extensionOp(
    'mask-extension',
    'MaskExtensionOp',
    'Mask Extension',
    'Show/hide layer objects by a geofence',
    [text('maskId', ''), toggle('maskByInstance', false)],
    p => ({ extension: { type: 'MaskExtension' }, props: p })
  ),
  extensionOp(
    'mask-3d-extension',
    'Mask3DExtensionOp',
    'Mask 3D Extension',
    'Show only a sphere around a lng/lat/alt (meters) of a Tile3DLayer, fading to white at the edge',
    [
      // Downtown Los Angeles
      field('Mask3DExtensionOp', 'targetPosition', [-118.2637, 34.0171, 0]),
      num('innerRadius', 1000, { min: 0, step: 1 }),
      num('fadeRange', 7, { min: 0, step: 0.1 }),
    ],
    p => ({ extension: { type: 'Mask3DExtension' }, props: p })
  ),
  extensionOp(
    'terrain-extension',
    'TerrainExtensionOp',
    'Terrain Extension',
    'Render a terrain layer on the map',
    [menu('terrainDrawMode', 'offset', ['offset', 'drape'])],
    p => ({ extension: { type: 'TerrainExtension' }, props: p })
  ),

  // Extensions with per-row values in deck take constants here; a per-row value is a
  // migration error, and a DataFilterExtension is a filter on the rows
  extensionOp(
    'path-style',
    'PathStyleExtensionOp',
    'Path Style',
    'Dashed and offset paths',
    [
      toggle('dash', true),
      toggle('highPrecisionDash', false),
      toggle('offset', false),
      menu('dashMode', 'segment', ['segment', 'path']),
      toggle('dashJustified', false),
      menu('dashUnits', 'widths', ['widths', 'pixels', 'meters', 'common']),
      field('PathStyleExtensionOp', 'getDashArray', [4, 4]),
      num('getOffset', 0, { min: -10000, max: 10000, step: 0.1 }),
      toggle('dashGapPickable', false),
    ],
    ({ dash, highPrecisionDash, offset, dashMode, ...props }) => ({
      extension: {
        type: 'PathStyleExtension',
        dash,
        // deck.gl turns dashes on whenever dashMode is set, so only pass it with dash on
        ...(dash ? { dashMode: highPrecisionDash ? 'path' : dashMode } : {}),
        offset,
      },
      props,
    })
  ),
  extensionOp(
    'collision-filter',
    'CollisionFilterExtensionOp',
    'Collision Filter',
    'Hide overlapping objects, keeping the higher priority one',
    [
      toggle('collisionEnabled', true),
      text('collisionGroup', 'default'),
      num('getCollisionPriority', 0),
    ],
    p => ({ extension: { type: 'CollisionFilterExtension' }, props: p })
  ),
  extensionOp(
    'fill-style',
    'FillStyleExtensionOp',
    'Fill Style',
    'Fill polygons with a pattern from an atlas',
    [
      toggle('fillPatternEnabled', true),
      toggle('proceduralPattern', false),
      toggle('fillPatternMask', true),
      menu('fillPatternSizeUnits', 'meters', ['pixels', 'meters', 'common']),
      text('fillPatternAtlas', ''),
      field('FillStyleExtensionOp', 'fillPatternMapping', null),
      text('getFillPattern', ''),
      num('getFillPatternScale', 1),
      field('FillStyleExtensionOp', 'getFillPatternOffset', [0, 0]),
      color('getFillPatternBackgroundColor', '#00000000'),
    ],
    ({ fillPatternEnabled, proceduralPattern, getFillPatternBackgroundColor, ...props }) => ({
      extension: { type: 'FillStyleExtension', pattern: fillPatternEnabled, proceduralPattern },
      props: { ...props, getFillPatternBackgroundColor: rgba(getFillPatternBackgroundColor) },
    })
  ),
  extensionOp(
    'brushing',
    'BrushingExtensionOp',
    'Brushing',
    'Show only objects near the pointer',
    [
      num('brushingRadius', 100, { min: 0, max: 100000 }),
      toggle('brushingEnabled', true),
      menu('brushingTarget', 'source', ['source', 'target', 'source_target', 'custom']),
      field('BrushingExtensionOp', 'getBrushingTarget', [0, 0]),
    ],
    p => ({ extension: { type: 'BrushingExtension' }, props: p })
  ),

  // --- layers deck loads itself --------------------------------------------------------
  layerOp(
    'bitmap',
    'BitmapLayerOp',
    'Bitmap Layer',
    'Render a raster image at specified boundaries',
    [
      url('image'),
      field(
        'BitmapLayerOp',
        'bounds',
        [
          [-122.5, 37.7],
          [-122.3, 37.9],
        ],
        true
      ),
      num('desaturate', 0, { min: 0, max: 1, step: 0.01 }),
      color('transparentColor', ''),
      color('tintColor', ''),
    ],
    (p, id) => {
      const { bounds, transparentColor, tintColor, ...rest } = p
      // Deck's own array defaults stand when a color is unset: null crashes BitmapLayer.draw
      return {
        ...layerOf('BitmapLayer', id, rest),
        bounds: flatBounds(bounds),
        ...(rgba(transparentColor) ? { transparentColor: rgba(transparentColor) } : {}),
        ...(rgba(tintColor) ? { tintColor: rgba(tintColor) } : {}),
      }
    }
  ),
  layerOp(
    'mvt',
    'MVTLayerOp',
    'MVT Layer',
    'Render Mapbox Vector Tiles (MVT)',
    [
      text('data', 'https://example.com/tiles/{z}/{x}/{y}.mvt'),
      num('minZoom', 0, { min: 0, max: 24, step: 0.1 }),
      num('maxZoom', 24, { min: 0, max: 24, step: 0.1 }),
      toggle('filled', true),
      toggle('stroked', false),
      toggle('lineAntialiasing', false),
      num('lineWidthMinPixels', 1, { min: 0, step: 0.1 }),
      color('getFillColor', '#000000ff'),
      color('getLineColor', '#000000ff'),
      num('getLineWidth', 1, { min: 0, step: 0.1 }),
      num('getPointRadius', 1, { step: 0.1 }),
      menu('pointRadiusUnits', 'pixels', ['pixels', 'meters']),
    ],
    (p, id) =>
      layerOf('MVTLayer', id, {
        ...p,
        getFillColor: rgba(p.getFillColor),
        getLineColor: rgba(p.getLineColor),
      })
  ),
  layerOp(
    'raster-tiles',
    'RasterTileLayerOp',
    'Raster Tile Layer',
    'Render a raster tile layer on the map',
    [
      text(
        'data',
        'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}'
      ),
      num('minZoom', 0, { min: 0, max: 24, step: 0.1 }),
      num('maxZoom', 24, { min: 0, max: 24, step: 0.1 }),
      num('tileSize', 256, { min: 1, step: 0.1 }),
    ],
    (p, id) => layerOf('RasterTileLayer', id, p)
  ),
  layerOp(
    'terrain',
    'TerrainLayerOp',
    'Terrain Layer',
    'Render a terrain mesh from heightmap tiles',
    [
      text('elevationData', 'https://example.com/elevation/{z}/{x}/{y}.png'),
      text('texture', ''),
      num('meshMaxError', 4, { min: 0, step: 0.1 }),
      field('TerrainLayerOp', 'elevationDecoder', {
        rScaler: 1,
        gScaler: 0,
        bScaler: 0,
        offset: 0,
      }),
      field('TerrainLayerOp', 'bounds', null, true),
      color('color', '#ffffffff'),
      toggle('wireframe', false),
    ],
    (p, id) => {
      const { bounds, color: tint, texture, ...rest } = p
      return {
        ...layerOf('TerrainLayer', id, rest),
        color: rgba(tint),
        ...(texture ? { texture } : {}),
        ...(bounds ? { bounds: flatBounds(bounds) } : {}),
      }
    }
  ),
  // Rebuilt when the Google or Cesium key changes, since the tiles load with it
  {
    usesKeys: ['googleMaps', 'cesium'],
    ...layerOp(
      'tile-3d',
      'Tile3DLayerOp',
      'Tile 3D Layer',
      'Render 3D tiles on the map (Google, Cesium, or a custom tileset URL)',
      [
        menu('provider', 'Google', ['Cesium', 'Generic', 'Google']),
        text('tilesetUrl', ''),
        menu('operation', 'terrain+draw', ['terrain+draw', 'draw', 'terrain']),
        toggle('wireframe', false),
        toggle('flatLighting', true),
        toggle('throttleRequests', false),
        num('pointSize', 1, { min: 0, step: 0.1 }),
        num('maxScreenSpaceError', 50, { min: 0, step: 0.1 }),
        num('maxMemoryUsage', 2024, { min: 0, step: 0.1 }),
      ],
      async (p, id) => {
        const {
          flatLighting,
          provider,
          tilesetUrl,
          throttleRequests,
          maxMemoryUsage,
          maxScreenSpaceError,
          ...rest
        } = p
        // The page's API keys: loaded here so the migrator can read this table without them
        const { getKeysStore } = await import('../noodles/keys-store')
        const { getKey } = getKeysStore()
        const googleKey = getKey('googleMaps')
        const cesiumToken = getKey('cesium')
        if (provider === 'Google' && !googleKey) {
          throw new Error(
            'Tile3DLayer: Google Maps API key is not set (add it in Settings > API Keys)'
          )
        }
        if (provider === 'Cesium' && !cesiumToken) {
          throw new Error(
            'Tile3DLayer: Cesium Ion access token is not set (add it in Settings > API Keys)'
          )
        }
        // Generic sends no credentials, so falling back to the Google tileset would fail
        if (provider === 'Generic' && !tilesetUrl) {
          throw new Error('Tile3DLayer: set Tileset URL to use the Generic provider')
        }
        const fallback =
          provider === 'Cesium'
            ? 'https://assets.ion.cesium.com/242005/tileset.json'
            : 'https://tile.googleapis.com/v1/3dtiles/root.json'
        const url = String(tilesetUrl || fallback)
        // Cesium ion's assets endpoint gives the tileset's URL and the credential its tiles need
        const ion =
          provider === 'Cesium'
            ? await (await import('@loaders.gl/tiles-3d/3d-tiles')).resolveCesiumIonTileset(
                cesiumToken,
                url.match(/\/([0-9]+)\/tileset\.json/)?.[1]
              )
            : undefined
        return {
          ...layerOf('Tile3DLayer', id, rest),
          data: ion?.url ?? url,
          loadOptions:
            provider === 'Google'
              ? { core: { fetch: { headers: { 'X-GOOG-API-KEY': googleKey } } } }
              : ion
                ? { tileset: { throttleRequests }, core: { credentials: ion.credentials } }
                : null,
          onTilesetLoad: (tileset: { setProps(p: Record<string, unknown>): void }) => {
            tileset.setProps({
              throttleRequests,
              maximumScreenSpaceError: maxScreenSpaceError,
              // The parameter is in megabytes
              cacheBytes: Number(maxMemoryUsage) * 1024 * 1024,
            })
          },
          _subLayerProps: flatLighting ? { scenegraph: { _lighting: 'flat' } } : undefined,
        }
      }
    ),
  },

  // --- basemap style -------------------------------------------------------------------
  {
    noodles: 'MapStyleConfiguratorOp',
    def: {
      type: 'map-style',
      label: 'Map Style',
      category: 'output',
      description:
        "A basemap style with your changes: layers hidden or recolored, from the style editor. Wire it into the deck's map style.",
      inputs: [],
      outputs: [{ name: 'mapStyle', type: 'value', shape: 'mapStyle' }],
      params: [
        url(
          'baseStyle',
          'https://basemaps.cartocdn.com/gl/dark-matter-nolabels-gl-style/style.json'
        ),
        field('MapStyleConfiguratorOp', 'overrides', { layers: [], global: {} }),
      ],
    },
    build: async p => {
      const base = p.baseStyle
      if (!base) return ''
      const overrides = (p.overrides ?? { layers: [], global: {} }) as never
      return styleWithChanges(base as string | Record<string, unknown>, overrides)
    },
  },

  // --- basemap sources -----------------------------------------------------------------
  {
    noodles: 'PMTilesOp',
    def: {
      type: 'pmtiles',
      label: 'PMTiles',
      category: 'output',
      description: 'Load a PMTiles archive as a MapLibre vector or raster source',
      inputs: [],
      outputs: [{ name: 'sourceConfig', type: 'value' }],
      params: [
        url('url'),
        menu('tileType', 'vector', ['vector', 'raster']),
        text('sourceLayer', ''),
        num('minZoom', 0, { min: 0, max: 22, step: 0.1 }),
        num('maxZoom', 14, { min: 0, max: 22, step: 0.1 }),
      ],
    },
    build: p =>
      p.url
        ? {
            type: p.tileType === 'raster' ? 'raster' : 'vector',
            url: `pmtiles://${p.url}`,
            minzoom: p.minZoom,
            maxzoom: p.maxZoom,
            // A raster source has no layers to pick from
            ...(p.sourceLayer && p.tileType !== 'raster' ? { sourceLayer: p.sourceLayer } : {}),
          }
        : null,
  },
  {
    noodles: 'XYZTileOp',
    def: {
      type: 'xyz-tiles',
      label: 'XYZ Tiles',
      category: 'output',
      description: 'Configure a raster XYZ tile source from a URL template ({z}/{x}/{y})',
      inputs: [],
      outputs: [{ name: 'sourceConfig', type: 'value' }],
      params: [
        text('url', 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'),
        text('subdomains', 'abc'),
        num('tileSize', 256, { min: 64, max: 1024, step: 64 }),
        num('minZoom', 0, { min: 0, max: 22, step: 0.1 }),
        num('maxZoom', 19, { min: 0, max: 22, step: 0.1 }),
        text('attribution', ''),
      ],
    },
    build: p => {
      const template = String(p.url ?? '')
      if (!template) return null
      const subdomains = String(p.subdomains ?? '')
      return {
        type: 'raster',
        tiles: subdomains ? [...subdomains].map(s => template.replace('{s}', s)) : [template],
        tileSize: p.tileSize,
        minzoom: p.minZoom,
        maxzoom: p.maxZoom,
        ...(p.attribution ? { attribution: p.attribution } : {}),
      }
    },
  },
]

/**
 * The value at `index`, as the Noodles SwitchOp chose it: the one below a decimal index, or with
 * `blend` the two either side interpolated.
 */
export function switchValue(values: unknown[], index: number, blend: boolean): unknown {
  if (values.length === 0) return undefined
  const i = Math.max(0, Math.min(Number.isFinite(index) ? index : 0, values.length - 1))
  const lower = Math.floor(i)
  if (!blend || lower === i) return values[lower]
  return d3.interpolate(values[lower] as object, values[Math.ceil(i)] as object)(i - lower)
}

export const DECK_OP_INDEX = new Map(DECK_OPS.map(o => [o.def.type, o]))
// The deck operator replacing a Noodles operator class
export const DECK_OP_FOR = new Map(DECK_OPS.map(o => [o.noodles, o]))

let registered = false

// Register every deck operator, and the curve operators, with the planner's catalog. Idempotent.
export function registerDeckOperators(): void {
  if (registered) return
  registered = true
  for (const op of DECK_OPS) registerOperator(op.def)
  registerValueOperators()
}
