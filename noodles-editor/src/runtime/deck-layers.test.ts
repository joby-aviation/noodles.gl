// Planner layers drawn by a real deck on WebGL, from a program run against DuckDB-Wasm.
import { Deck, type Layer, MapView, OrthographicView } from '@deck.gl/core'
import { type EditorDoc, lowerDocument, parameterValues } from '@noodles.gl/planner'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { DeckLayerBuilder, drawnRows } from './deck-layers'
import { DuckDbEngine } from './duckdb'
import { ProgramRuntime } from './program-runtime'

const SIZE = 100

const doc: EditorDoc = {
  version: 1,
  name: 'one dot',
  nodes: [
    { id: 'src', op: 'sql', x: 0, y: 0, params: { query: 'SELECT 0.0 AS x, 0.0 AS y, 40.0 AS r' } },
    {
      id: 'dots',
      op: 'scatter',
      x: 0,
      y: 0,
      params: { position: '[x, y]', color: '[0.0, 0.0, 1.0]', radius: 'r', radiusScale: 1 },
    },
    { id: 'map', op: 'deck', x: 0, y: 0, params: {} },
  ],
  edges: [
    { id: 'e1', source: 'src', sourcePort: 'out', target: 'dots', targetPort: 'in' },
    { id: 'e2', source: 'dots', sourcePort: 'out', target: 'map', targetPort: 'layers' },
  ],
}

let deck: Deck<OrthographicView> | null = null
let canvas: HTMLCanvasElement | null = null

// Deck's render loop needs real requestAnimationFrame and timers
beforeAll(() => {
  vi.useRealTimers()
})
afterAll(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  deck?.finalize()
  canvas?.remove()
  deck = null
  canvas = null
})

async function draw(layers: Layer[]) {
  canvas = document.createElement('canvas')
  canvas.style.width = `${SIZE}px`
  canvas.style.height = `${SIZE}px`
  document.body.appendChild(canvas)
  const errors: Error[] = []
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Deck did not render')), 10000)
    deck = new Deck({
      canvas,
      width: SIZE,
      height: SIZE,
      useDevicePixels: false,
      views: new OrthographicView(),
      initialViewState: { target: [0, 0, 0], zoom: 0 },
      layers,
      onError: error => {
        errors.push(error)
      },
      onAfterRender: () => {
        if (layers.every(l => l.isLoaded) || errors.length) {
          clearTimeout(timeout)
          resolve()
        }
      },
    })
  })
  expect(errors).toEqual([])
  const read = document.createElement('canvas')
  read.width = SIZE
  read.height = SIZE
  const ctx = read.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('Missing canvas')
  ctx.drawImage(canvas, 0, 0, SIZE, SIZE)
  return (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data)
}

describe('DeckLayerBuilder', () => {
  it('draws a planned scatter layer from binary attributes', async () => {
    const engine = await DuckDbEngine.open()
    const runtime = new ProgramRuntime(engine)
    const lowered = lowerDocument(doc)
    expect(lowered.errors).toEqual([])
    const values = parameterValues(lowered, { T: 0, F: 0 }).values
    await runtime.setGraph(lowered.graph, values)
    expect(runtime.program()?.errors).toEqual([])
    expect(runtime.layers().map(l => [l.id, l.error, l.data?.rows])).toEqual([
      ['dots', undefined, 1],
    ])

    const builder = new DeckLayerBuilder()
    const inputs = () =>
      runtime.layers().map(l => ({
        id: l.id,
        kind: l.plan.kind,
        data: l.data,
        bindings: l.plan.plan.layer?.bindings ?? [],
        props: l.props,
      }))
    const layers = builder.build(inputs()).get('dots') ?? []
    expect(layers).toHaveLength(1)
    const pixel = await draw(layers)
    // A 40px radius from the binary radius attribute covers the center and stops before the corner.
    expect(pixel(50, 50)).toEqual([0, 0, 255, 255])
    expect(pixel(70, 50)).toEqual([0, 0, 255, 255])
    expect(pixel(2, 2)[3]).toBe(0)

    // A prop change reuses the binary data object, so deck re-uploads nothing.
    await runtime.setValues({ ...values, dots__radiusScale: 2 })
    const next = builder.build(inputs()).get('dots') ?? []
    expect(builder.metrics().rebuilt).toBe(0)
    expect(next[0].props.data).toBe(layers[0].props.data)
    expect((next[0].props as unknown as Record<string, unknown>).radiusScale).toBe(2)
    await engine.close()
  })
})

// #891: what the depth toggles draw. Two overlapping dots at different depths: with depth
// testing on, the nearer one shows where they overlap whichever is drawn first.
describe('DeckLayerBuilder depth toggles', () => {
  const dot = (id: string, z: number, fillColor: number[], props: Record<string, unknown> = {}) =>
    new DeckLayerBuilder()
      .build([
        {
          id,
          kind: 'scatter',
          // Color and radius per row, as the planned scatter test above draws them
          data: {
            rows: 1,
            attributes: new Map([
              ['P', { data: new Float32Array([0, 0, z]), width: 3 }],
              ['C', { data: new Float32Array(fillColor.map(c => c / 255)), width: 3 }],
              ['R', { data: new Float32Array([40]), width: 1 }],
            ]),
            strings: new Map(),
            evalMs: 0,
            code: '',
          },
          bindings: [
            { channel: 'position', attribute: 'P' },
            { channel: 'color', attribute: 'C' },
            { channel: 'radius', attribute: 'R' },
          ],
          props: { radiusScale: 1, ...props } as never,
        },
      ])
      .get(id) ?? []
  const RED = [255, 0, 0, 255]
  const BLUE = [0, 0, 255, 255]
  // Both behind the target, inside the view's near and far planes (a dot at z = 10 is in front of
  // the near plane and never draws)
  const red = (props?: Record<string, unknown>) => dot('red', -1, [255, 0, 0], props)
  const blue = (props?: Record<string, unknown>) => dot('blue', -5, [0, 0, 255], props)
  const center = async (layers: Layer[]) => {
    const pixel = await draw(layers)
    const c = pixel(50, 50)
    deck?.finalize()
    canvas?.remove()
    deck = null
    return c
  }

  it('hides the farther layer whichever is drawn first, and the toggles undo that', async () => {
    // A single dot in the plane draws at all
    expect(await center(red()), 'red alone').toEqual(RED)
    expect(await center(blue()), 'blue alone').toEqual(BLUE)
    const near = await center([...red(), ...blue()])
    expect(await center([...blue(), ...red()])).toEqual(near)
    expect([RED, BLUE]).toContainEqual(near)
    const redIsNear = near[0] === 255
    // The farther one drawn second, without depth testing, draws over the nearer one
    const farOver = redIsNear
      ? [...red(), ...blue({ depthTest: false })]
      : [...blue(), ...red({ depthTest: false })]
    expect(await center(farOver)).toEqual(redIsNear ? BLUE : RED)
    // The nearer one drawn first, writing no depth, doesn't hide the farther one drawn after it
    const nearNoWrite = redIsNear
      ? [...red({ depthWrite: false }), ...blue()]
      : [...blue({ depthWrite: false }), ...red()]
    expect(await center(nearNoWrite)).toEqual(redIsNear ? BLUE : RED)
  })
})

describe('DeckLayerBuilder aggregation layers', () => {
  it('bins binary positions and weights into hexagons', async () => {
    const n = 50
    const position = new Float32Array(n * 2)
    for (let i = 0; i < n; i++) {
      position[i * 2] = -122.42 + (i % 5) * 0.002
      position[i * 2 + 1] = 37.77 + Math.floor(i / 5) * 0.002
    }
    const weight = new Float32Array(n).fill(2)
    const builder = new DeckLayerBuilder()
    const layers =
      builder
        .build([
          {
            id: 'bins',
            kind: 'hexagon',
            data: {
              rows: n,
              attributes: new Map([
                ['P', { data: position, width: 2 }],
                ['w', { data: weight, width: 1 }],
              ]),
              strings: new Map(),
              evalMs: 0,
              code: '',
            },
            bindings: [
              { channel: 'position', attribute: 'P' },
              { channel: 'colorWeight', attribute: 'w' },
            ],
            props: { radius: 200, extruded: false },
          },
        ])
        .get('bins') ?? []
    canvas = document.createElement('canvas')
    document.body.appendChild(canvas)
    const map = new Deck({
      canvas,
      width: SIZE,
      height: SIZE,
      views: new MapView(),
      initialViewState: { longitude: -122.416, latitude: 37.78, zoom: 13 },
      layers,
    })
    deck = map as unknown as Deck<OrthographicView>
    await new Promise(resolve => setTimeout(resolve, 1000))
    const manager = (map as unknown as { layerManager?: { getLayers(): Layer[] } }).layerManager
    const cells = manager?.getLayers().find(l => l.id.endsWith('-cells'))
    expect(cells?.getNumInstances()).toBeGreaterThan(0)
    // An aggregation that read nothing leaves deck's sentinel domain, [3e38, -3e38].
    const props = cells?.props as unknown as { colorDomain?: number[] } | undefined
    const domain = props?.colorDomain ?? [1, 0]
    expect(domain[0]).toBeLessThanOrEqual(domain[1])
    expect(domain[1]).toBeGreaterThan(0)
  })
})

describe('DeckLayerBuilder mesh layers', () => {
  it('turns per-row orientation and scale into the instance model matrix deck reads', () => {
    const builder = new DeckLayerBuilder()
    const [layer] =
      builder
        .build([
          {
            id: 'meshes',
            kind: 'mesh',
            data: {
              rows: 2,
              attributes: new Map([
                ['P', { data: new Float32Array([0, 0, 0, 1, 1, 0]), width: 3 }],
                ['O', { data: new Float32Array([0, 0, 0, 0, 90, 0]), width: 3 }],
                ['S', { data: new Float32Array([1, 1, 1, 2, 2, 2]), width: 3 }],
              ]),
              strings: new Map(),
              evalMs: 0,
              code: '',
            },
            bindings: [
              { channel: 'position', attribute: 'P' },
              { channel: 'orientation', attribute: 'O' },
              { channel: 'scale', attribute: 'S' },
            ],
            props: {},
          },
        ])
        .get('meshes') ?? []
    const data = layer.props.data as unknown as {
      attributes: Record<string, { value: Float32Array; size: number }>
    }
    const matrix = data.attributes.instanceModelMatrix
    expect(matrix.size).toBe(12)
    expect([...matrix.value.slice(0, 9)].map(v => Math.round(v) || 0)).toEqual([
      1, 0, 0, 0, 1, 0, 0, 0, 1,
    ])
    // Yaw 90 degrees at scale 2: x maps to y and y to -x.
    expect([...matrix.value.slice(12, 21)].map(v => Math.round(v) || 0)).toEqual([
      0, 2, 0, -2, 0, 0, 0, 0, 2,
    ])
    expect(data.attributes.getOrientation).toBeUndefined()
  })
})

describe('DeckLayerBuilder other row layers', () => {
  const data = (
    rows: number,
    attributes: [string, Float32Array, number][],
    strings: [string, string[]][] = []
  ) => ({
    rows,
    attributes: new Map(attributes.map(([name, values, width]) => [name, { data: values, width }])),
    strings: new Map(strings),
    evalMs: 0,
    code: '',
  })
  const P = new Float32Array([-40, -40, 40, 40])

  // Six layer kinds compile their shaders on software WebGL, which takes CI past the default
  // 15 s
  it('draws lines, point clouds, square cells, text, screen grids and contours without errors', async () => {
    const builder = new DeckLayerBuilder()
    const built = builder.build([
      {
        id: 'lines',
        kind: 'line',
        data: data(1, [
          ['S', new Float32Array([-40, 0]), 2],
          ['T', new Float32Array([40, 0]), 2],
        ]),
        bindings: [
          { channel: 'sourcePosition', attribute: 'S' },
          { channel: 'targetPosition', attribute: 'T' },
        ],
        props: { widthScale: 4, color: [255, 0, 0] },
      },
      {
        id: 'cloud',
        kind: 'point-cloud',
        data: data(2, [['P', P, 2]]),
        bindings: [{ channel: 'position', attribute: 'P' }],
        props: { pointSize: 6, color: [0, 255, 0] },
      },
      {
        id: 'cells',
        kind: 'column',
        data: data(2, [['P', P, 2]]),
        bindings: [{ channel: 'position', attribute: 'P' }],
        props: { cellSize: 10, extruded: false },
      },
      {
        id: 'labels',
        kind: 'text',
        data: data(
          2,
          [
            ['P', P, 2],
            ['C', new Float32Array([1, 0, 0, 0, 0, 1]), 3],
            ['Z', new Float32Array([1, 2]), 1],
          ],
          [['N', ['a', 'b']]]
        ),
        bindings: [
          { channel: 'position', attribute: 'P' },
          { channel: 'text', attribute: 'N' },
          { channel: 'color', attribute: 'C' },
          { channel: 'size', attribute: 'Z' },
        ],
        props: { size: 10 },
      },
      {
        id: 'screen',
        kind: 'screen-grid',
        data: data(2, [['P', P, 2]]),
        bindings: [{ channel: 'position', attribute: 'P' }],
        props: { cellSizePixels: 20 },
      },
      {
        id: 'iso',
        kind: 'contour',
        data: data(2, [['P', P, 2]]),
        bindings: [{ channel: 'position', attribute: 'P' }],
        props: { cellSize: 10, contours: '[{"threshold":1,"color":[255,255,255]}]' },
      },
    ])
    expect([...built.keys()]).toEqual(['lines', 'cloud', 'cells', 'labels', 'screen', 'iso'])
    // deck's own names: its bundle renames some classes
    const kinds = [...built.values()]
      .flat()
      .map(l => (l.constructor as unknown as { layerName: string }).layerName)
    expect(kinds).toEqual([
      'LineLayer',
      'PointCloudLayer',
      'GridCellLayer',
      'TextLayer',
      'ScreenGridLayer',
      'ContourLayer',
    ])
    const texts = (
      (built.get('labels') ?? [])[0].props as unknown as {
        data: { color?: number[]; size?: number }[]
      }
    ).data
    // Per-row colors arrive as 0–255, per-row sizes as multipliers
    expect(texts.map(t => [t.color?.slice(0, 3), t.size])).toEqual([
      [[255, 0, 0], 1],
      [[0, 0, 255], 2],
    ])
    // Every kind renders with no errors (draw throws on one), and the red line shows
    const pixel = await draw([...built.values()].flat())
    const all = Array.from({ length: 100 * 100 }, (_, k) => pixel(k % 100, Math.floor(k / 100)))
    expect(all.some(p => p[0] === 255 && p[1] === 0 && p[2] === 0 && p[3] === 255)).toBe(true)
  }, 60_000)
})

describe('DeckLayerBuilder style props', () => {
  const rows = (n: number, attributes: [string, Float32Array, number][] = []) => ({
    rows: n,
    attributes: new Map(attributes.map(([name, values, width]) => [name, { data: values, width }])),
    strings: new Map(),
    evalMs: 0,
    code: '',
  })
  const P = new Float32Array([0, 0, 1, 1])
  const build = (kind: string, props: Record<string, unknown>, bindings = [['position', 'P']]) => {
    const layers =
      new DeckLayerBuilder()
        .build([
          {
            id: 'it',
            kind: kind as never,
            data: rows(2, [['P', P, 2]]),
            bindings: bindings.map(([channel, attribute]) => ({ channel, attribute })),
            props: props as never,
          },
        ])
        .get('it') ?? []
    return layers.map(l => l.props as unknown as Record<string, unknown>)
  }

  // #891: WebGL's legacy names, which undo deck's own depthTest: true, and luma 9's for WebGPU
  it('turns the depth toggles into luma parameters, with the blend preset', () => {
    expect(build('scatter', {})[0].parameters).toEqual({})
    expect(build('scatter', { depthTest: false, depthWrite: false })[0].parameters).toEqual({
      depthTest: false,
      depthCompare: 'always',
      depthWriteEnabled: false,
      depthMask: false,
    })
    expect(build('scatter', { blend: 'additive', depthTest: false })[0].parameters).toMatchObject({
      blend: true,
      depthCompare: 'always',
    })
  })

  it('passes outlines, facing and antialiasing to a scatterplot', () => {
    const [p] = build('scatter', {
      stroked: true,
      lineColor: [10, 20, 30],
      lineWidthScale: 3,
      lineWidthUnits: 'meters',
      billboard: true,
      antialiasing: false,
    })
    expect(p).toMatchObject({
      stroked: true,
      getLineColor: [10, 20, 30, 255],
      getLineWidth: 1,
      lineWidthScale: 3,
      lineWidthUnits: 'meters',
      billboard: true,
      antialiasing: false,
    })
  })

  it('keeps a trigger for every constant color, not only the last', () => {
    const [p] = build('scatter', { fillColor: [1, 2, 3], lineColor: [4, 5, 6] })
    expect(p.updateTriggers).toMatchObject({ getFillColor: '1,2,3,255', getLineColor: '4,5,6,255' })
  })

  it('reads 0 as no pixel limit, and a pair of numbers as a domain', () => {
    expect(build('line', { widthMaxPixels: 0 })[0].widthMaxPixels).toBe(Number.MAX_SAFE_INTEGER)
    expect(build('line', { widthMaxPixels: 8 })[0].widthMaxPixels).toBe(8)
    const [hex] = build('hexagon', { colorDomain: '0, 50', elevationRange: '10, 20' })
    expect(hex).toMatchObject({ colorDomain: [0, 50], elevationRange: [10, 20] })
    expect(build('hexagon', { colorDomain: '' })[0].colorDomain).not.toEqual([0, 50])
  })

  it('shapes path ends and joints, and columns', () => {
    const [path] = build('path', {
      capRounded: false,
      jointRounded: false,
      miterLimit: 2,
    })
    expect(path).toMatchObject({
      capRounded: false,
      jointRounded: false,
      miterLimit: 2,
    })
    const [column] = build('column', {
      radiusUnits: 'pixels',
      diskResolution: 6,
      offsetX: 0.5,
      extruded: false,
      stroked: true,
      lineColor: [0, 0, 0],
      wireframe: true,
    })
    expect(column).toMatchObject({
      radiusUnits: 'pixels',
      diskResolution: 6,
      offset: [0.5, 0],
      extruded: false,
      stroked: true,
      getLineColor: [0, 0, 0, 255],
      wireframe: true,
    })
  })

  // #888: rows past 5,000 used to be dropped, while the node said all of them drew
  it('draws every label and icon row, or the first Max rows', () => {
    const n = 6000
    const positions = new Float32Array(n * 2)
    const drawn = (kind: string, props: Record<string, unknown>) => {
      const [layer] =
        new DeckLayerBuilder()
          .build([
            {
              id: kind,
              kind: kind as never,
              data: {
                ...rows(n, [['P', positions, 2]]),
                strings: new Map([['T', Array.from({ length: n }, () => 'x')]]),
              },
              bindings: [
                { channel: 'position', attribute: 'P' },
                { channel: kind, attribute: 'T' },
              ],
              props: props as never,
            },
          ])
          .get(kind) ?? []
      return (layer?.props.data as { length: number } | undefined)?.length
    }
    for (const kind of ['text', 'icon']) {
      expect(drawn(kind, {}), kind).toBe(n)
      expect(drawn(kind, { maxRows: 0 }), kind).toBe(n)
      expect(drawn(kind, { maxRows: 2000 }), kind).toBe(2000)
      expect(drawn(kind, { maxRows: 9000 }), kind).toBe(n)
    }
    // What the node's card counts
    expect(drawnRows('text', n, { maxRows: 2000 })).toBe(2000)
    expect(drawnRows('scatter', n, { maxRows: 2000 })).toBe(n)
  })

  it('wraps and pads text, and caps an icon', () => {
    const texts = (kind: string, props: Record<string, unknown>) =>
      new DeckLayerBuilder()
        .build([
          {
            id: 't',
            kind: kind as never,
            data: {
              ...rows(1, [['P', new Float32Array([0, 0]), 2]]),
              strings: new Map([['T', ['hi']]]),
            },
            bindings: [
              { channel: 'position', attribute: 'P' },
              { channel: kind === 'text' ? 'text' : 'icon', attribute: 'T' },
            ],
            props: props as never,
          },
        ])
        .get('t')?.[0]?.props as unknown as Record<string, unknown>
    expect(
      texts('text', { maxWidth: 0, backgroundPadding: 4, wordBreak: 'break-all' })
    ).toMatchObject({
      maxWidth: -1,
      backgroundPadding: [4, 4],
      wordBreak: 'break-all',
    })
    expect(texts('icon', { sizeMaxPixels: 64, sizeBasis: 'width' })).toMatchObject({
      sizeMaxPixels: 64,
      sizeBasis: 'width',
    })
  })
})

describe('DeckLayerBuilder per-row channels', () => {
  const W = new Float32Array([2, 5])
  const C = new Float32Array([1, 0, 0, 0, 1, 0])
  // Two rows with a position, a width-like number `W` and a color `C`, bound to the channels given
  const build = (kind: string, channels: Record<string, string>, props = {}) =>
    (
      new DeckLayerBuilder()
        .build([
          {
            id: 'it',
            kind: kind as never,
            data: {
              rows: 2,
              attributes: new Map([
                ['P', { data: new Float32Array([0, 0, 1, 1]), width: 2 }],
                ['W', { data: W, width: 1 }],
                ['C', { data: C, width: 3 }],
              ]),
              strings: new Map([['T', ['a', 'b']]]),
              evalMs: 0,
              code: '',
            },
            bindings: Object.entries({ position: 'P', ...channels }).map(
              ([channel, attribute]) => ({
                channel,
                attribute,
              })
            ),
            props: props as never,
          },
        ])
        .get('it') ?? []
    ).map(l => l.props as unknown as Record<string, unknown>)
  const attributes = (p: Record<string, unknown>) =>
    (p.data as { attributes: Record<string, { value: ArrayLike<number> }> }).attributes

  it('draws a scatterplot and a column outline per row', () => {
    for (const kind of ['scatter', 'column']) {
      const [p] = build(kind, { lineColor: 'C', lineWidth: 'W' }, { stroked: true })
      expect(Array.from(attributes(p).getLineWidth.value)).toEqual([2, 5])
      expect(Array.from(attributes(p).getLineColor.value)).toEqual([255, 0, 0, 255, 0, 255, 0, 255])
      expect(p.getLineWidth).toBeUndefined()
      // No constant outline color for deck to draw instead
      expect(p.updateTriggers).not.toHaveProperty('getLineColor')
    }
  })

  it('draws a trail width and an arc tilt per row, and a constant tilt without one', () => {
    const [trips] = build('trips', { width: 'W' })
    expect(Array.from(attributes(trips).getWidth.value)).toEqual([2, 5])
    expect(trips.getWidth).toBeUndefined()
    expect(build('trips', {})[0].getWidth).toBe(1)
    const [arc] = build('arc', { sourcePosition: 'P', targetPosition: 'P', tilt: 'W' }, { tilt: 9 })
    expect(Array.from(attributes(arc).getTilt.value)).toEqual([2, 5])
    expect(arc.getTilt).toBeUndefined()
    expect(build('arc', { sourcePosition: 'P', targetPosition: 'P' }, { tilt: 9 })[0].getTilt).toBe(
      9
    )
  })

  it('draws a polygon outline width per vertex of its rings', () => {
    const [, outline] = build('polygon', { lineWidth: 'W' }, { stroked: true })
    expect(Array.from(attributes(outline).getWidth.value)).toEqual([2, 5])
    expect(outline.getWidth).toBeUndefined()
    expect(build('polygon', {}, { stroked: true })[1].getWidth).toBe(1)
  })

  it('closes and turns every ring of an extruded polygon, for its walls and their lighting', () => {
    // A square with a square hole, then a triangle: 11 vertices, each ring's last left open
    const xy = [0, 0, 9, 0, 9, 9, 0, 9, 3, 3, 3, 6, 6, 6, 6, 3, 20, 0, 29, 0, 20, 9]
    const input = (extruded: boolean) => ({
      id: 'it',
      kind: 'polygon' as const,
      data,
      bindings: [
        { channel: 'position', attribute: 'P' },
        { channel: 'elevation', attribute: 'H' },
      ],
      props: { extruded },
    })
    const data = {
      rows: 11,
      attributes: new Map([
        ['P', { data: new Float32Array(xy), width: 2 }],
        ['H', { data: Float32Array.from({ length: 11 }, (_, i) => (i < 8 ? 5 : 7)), width: 1 }],
      ]),
      starts: new Uint32Array([0, 8]),
      rings: new Uint32Array([0, 4, 8]),
      strings: new Map(),
      evalMs: 0,
      code: '',
    }
    const builder = new DeckLayerBuilder()
    const draw = (extruded: boolean) => {
      const [layer] = builder.build([input(extruded) as never]).get('it') ?? []
      return layer.props.data as unknown as {
        startIndices: Uint32Array
        attributes: Record<string, { value: ArrayLike<number> }>
      }
    }
    const vertex = (d: ReturnType<typeof draw>, i: number) =>
      Array.from(d.attributes.getPolygon.value).slice(i * 3, i * 3 + 2)
    const walls = draw(true)
    expect(Array.from(walls.startIndices)).toEqual([0, 10])
    expect([4, 9, 13].map(i => vertex(walls, i))).toEqual([
      [0, 0],
      [3, 3],
      [20, 0],
    ])
    // The outlines ran counterclockwise and the hole clockwise: each is turned, for its lighting
    expect([1, 6, 11].map(i => vertex(walls, i))).toEqual([
      [0, 9],
      [6, 3],
      [20, 9],
    ])
    expect(Array.from(walls.attributes.getElevation.value).slice(9)).toEqual([5, 7, 7, 7, 7])
    // Turning walls off and on again rebuilds the shape from the same rows
    expect(Array.from(draw(false).startIndices)).toEqual([0, 8])
    expect(Array.from(draw(true).startIndices)).toEqual([0, 10])
  })

  it('gives each label its own border, or the constant one', () => {
    const [text] = build(
      'text',
      { text: 'T', borderColor: 'C' },
      { background: true, borderWidth: 3, borderColor: [0, 0, 255] }
    )
    const rows = text.data as { borderColor?: number[]; borderWidth?: number }[]
    const color = text.getBorderColor as (d: unknown) => number[]
    const width = text.getBorderWidth as (d: unknown) => number
    expect(color(rows[1])).toEqual([0, 255, 0, 255])
    expect(width(rows[1])).toBe(3)
    const [by] = build('text', { text: 'T', borderWidth: 'W' }, { borderColor: [0, 0, 255] })
    const byRows = by.data as unknown[]
    expect((by.getBorderWidth as (d: unknown) => number)(byRows[1])).toBe(5)
    expect((by.getBorderColor as (d: unknown) => number[])(byRows[1])).toEqual([0, 0, 255, 255])
  })
})

describe('DeckLayerBuilder longitude wrapping', () => {
  // One path from 179° east across the antimeridian to 179° west, red turning blue
  const crossing = (props: Record<string, unknown>) =>
    new DeckLayerBuilder()
      .build([
        {
          id: 'route',
          kind: 'path',
          data: {
            rows: 2,
            starts: new Uint32Array([0]),
            attributes: new Map([
              ['P', { data: new Float32Array([179, 0, -179, 2]), width: 2 }],
              ['C', { data: new Float32Array([1, 0, 0, 0, 0, 1]), width: 3 }],
            ]),
            strings: new Map(),
            evalMs: 0,
            code: '',
          },
          bindings: [
            { channel: 'position', attribute: 'P' },
            { channel: 'color', attribute: 'C' },
          ],
          props: props as never,
        },
      ])
      .get('route')?.[0]?.props.data as unknown as {
      length: number
      startIndices: Uint32Array
      attributes: Record<string, { value: ArrayLike<number> }>
    }

  it('cuts a path at ±180° when wrapping, meeting the edge halfway in every attribute', () => {
    const data = crossing({ wrapLongitude: true })
    expect(data.length).toBe(2)
    expect(Array.from(data.startIndices)).toEqual([0, 2])
    expect(Array.from(data.attributes.getPath.value)).toEqual([
      179, 0, 0, 180, 1, 0, -180, 1, 0, -179, 2, 0,
    ])
    // The color where it crosses is halfway from red to blue, on both sides
    expect(Array.from(data.attributes.getColor.value).slice(4, 12)).toEqual([
      127, 0, 127, 255, 127, 0, 127, 255,
    ])
  })

  it('draws the path whole when not wrapping', () => {
    expect(crossing({}).length).toBe(1)
  })
})
