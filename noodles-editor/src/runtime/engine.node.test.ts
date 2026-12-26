// The engine's bridge from host operators to the planner: rows into DuckDB, layers to deck.
import { type DocNode, type EditorDoc, registerOperator } from '@noodles.gl/planner'
import { beforeAll, describe, expect, it } from 'vitest'
import { type NodeDuck, openNodeDuck } from './__tests__/duckdb-node'
import { Engine, type EngineHost } from './engine'
import { registerHostOperators } from './host/host-ops'
import { HostRunner } from './host/host-runner'

let duck: NodeDuck
beforeAll(async () => {
  duck = await openNodeDuck()
  registerOperator({
    type: 'RowsTestOp',
    label: 'Rows',
    category: 'host',
    description: '',
    inputs: [],
    outputs: [{ name: 'data', type: 'value' }],
    params: [],
  })
}, 60_000)

const doc: EditorDoc = {
  version: 1,
  name: 'bridge',
  nodes: [
    { id: '/rows', op: 'RowsTestOp', x: 0, y: 0, params: {} },
    { id: '/dots', op: 'scatter', x: 0, y: 0, params: { position: '[lng, lat]' } },
    { id: '/map', op: 'deck', x: 0, y: 0, params: { basemap: 'none' } },
  ],
  edges: [
    { id: 'e1', source: '/rows', sourcePort: 'data', target: '/dots', targetPort: 'in' },
    {
      id: 'e2',
      source: '/dots',
      sourcePort: 'out',
      target: '/map',
      targetPort: 'layers',
      index: 0,
    },
    // The same output into the deck's layers: host layers pass through, never into DuckDB.
    {
      id: 'e3',
      source: '/rows',
      sourcePort: 'data',
      target: '/map',
      targetPort: 'layers',
      index: 1,
    },
  ],
}

describe('Engine host bridge', () => {
  it('hands host rows to a planner table input once, flattening GeoJSON-style properties', async () => {
    const rows = [
      { lng: 1, lat: 2, properties: { name: 'a' } },
      { lng: 3, lat: 4, properties: { name: 'b', lng: 'clash' } },
    ]
    const files: string[] = []
    let runs = 0
    const host: EngineHost = {
      runner: {
        run: async () => {
          runs++
          return { errors: [] }
        },
        output: (id, port) => (id === '/rows' && port === 'data' ? rows : undefined),
        idle: async () => undefined,
      },
      layer: d => d as never,
      widget: d => d,
      view: d => d,
    }
    const engine = new Engine(duck, {
      host,
      registerFile: async (name, bytes) => {
        files.push(name)
        duck.registerText(name, new TextDecoder().decode(bytes))
      },
    })
    await engine.setDoc(doc)
    await engine.settle()
    expect(engine.lowering()?.errors).toEqual([])
    expect(files).toEqual(['__host_1.json'])
    expect(engine.runtime.error()).toBeUndefined()
    expect(engine.runtime.program()?.errors).toEqual([])
    const layer = engine.runtime.layers().find(l => l.id === '/dots')
    expect(layer?.data?.rows).toBe(2)
    const rel = engine.runtime.program()?.relations.find(r => r.id === '/rows#data')
    expect(await duck.rows(`SELECT name, p_lng FROM ${rel?.ref} ORDER BY name`)).toEqual([
      { name: 'a', p_lng: null },
      { name: 'b', p_lng: 'clash' },
    ])

    // The same output again (the host operator was reused) writes nothing.
    await engine.setTime(1)
    await engine.settle()
    expect(runs).toBeGreaterThan(1)
    expect(files).toEqual(['__host_1.json'])
  })

  it('hands a host FeatureCollection to DuckDB spatial, for a geojson node to draw', async () => {
    const collection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: 'a' },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
          },
        },
      ],
    }
    const host: EngineHost = {
      runner: {
        run: async () => ({ errors: [] }),
        output: (id, port) => (id === '/reader' && port === 'data' ? collection : undefined),
        idle: async () => undefined,
      },
      layer: d => d as never,
      widget: d => d,
      view: d => d,
    }
    const engine = new Engine(duck, {
      host,
      registerFile: async (name, bytes) => duck.registerText(name, new TextDecoder().decode(bytes)),
    })
    await engine.setDoc({
      version: 1,
      name: 'features',
      nodes: [
        { id: '/reader', op: 'RowsTestOp', x: 0, y: 0, params: {} },
        { id: '/shapes', op: 'geojson', x: 0, y: 0, params: {} },
        {
          id: '/fill',
          op: 'polygon',
          x: 0,
          y: 0,
          params: { position: '[lng, lat]', pathId: 'id', ringId: 'ring', order: 'vertex' },
        },
        { id: '/map', op: 'deck', x: 0, y: 0, params: { basemap: 'none' } },
      ],
      edges: [
        { id: 'e1', source: '/reader', sourcePort: 'data', target: '/shapes', targetPort: 'in' },
        { id: 'e2', source: '/shapes', sourcePort: 'polygons', target: '/fill', targetPort: 'in' },
        { id: 'e3', source: '/fill', sourcePort: 'out', target: '/map', targetPort: 'layers' },
      ],
    })
    await engine.settle()
    expect(engine.lowering()?.errors).toEqual([])
    expect(engine.runtime.layers().find(l => l.id === '/fill')?.data?.rows).toBe(3)
  })

  it('hands a host operator a geometry node’s features as a FeatureCollection', async () => {
    let planner: ((nodeId: string, port: string) => unknown) | undefined
    const host: EngineHost = {
      runner: {
        run: async (_doc, options) => {
          planner = options.planner as never
          return { errors: [] }
        },
        output: () => undefined,
        idle: async () => undefined,
      },
      layer: d => d as never,
      widget: d => d,
      view: d => d,
    }
    const engine = new Engine(duck, { host, registerFile: async () => undefined })
    await engine.setDoc({
      version: 1,
      name: 'point',
      nodes: [
        { id: '/origin', op: 'point', x: 0, y: 0, params: { lng: 3, lat: 4 } },
        { id: '/dot', op: 'scatter', x: 0, y: 0, params: { position: 'geom' } },
        { id: '/reader', op: 'RowsTestOp', x: 0, y: 0, params: {} },
        { id: '/map', op: 'deck', x: 0, y: 0, params: { basemap: 'none' } },
      ],
      edges: [
        { id: 'e1', source: '/origin', sourcePort: 'out', target: '/dot', targetPort: 'in' },
        { id: 'e2', source: '/dot', sourcePort: 'out', target: '/map', targetPort: 'layers' },
      ],
    })
    await engine.settle()
    expect(engine.lowering()?.errors).toEqual([])
    const fc = (await planner?.('/origin', 'out')) as GeoJSON.FeatureCollection
    expect(fc.type).toBe('FeatureCollection')
    expect(fc.features.map(f => f.geometry)).toEqual([{ type: 'Point', coordinates: [3, 4] }])
  })

  it('hands a host operator rows that no layer draws', async () => {
    let read: unknown
    const host: EngineHost = {
      runner: {
        run: async (_doc, options) => {
          read = await options.planner('/cities', 'out')
          return { errors: [] } as never
        },
        output: () => undefined,
        idle: async () => undefined,
      },
      layer: d => d as never,
      widget: d => d,
      view: d => d,
    }
    const engine = new Engine(duck, { host, registerFile: async () => undefined })
    await engine.setDoc({
      version: 1,
      name: 'undrawn',
      nodes: [
        { id: '/cities', op: 'sql', x: 0, y: 0, params: { query: "SELECT 'Oslo' AS city" } },
        { id: '/reader', op: 'RowsTestOp', x: 0, y: 0, params: {} },
        { id: '/map', op: 'deck', x: 0, y: 0, params: { basemap: 'none' } },
      ],
      edges: [
        {
          id: 'e1',
          source: '/cities',
          sourcePort: 'out',
          target: '/reader',
          targetPort: 'par:data',
        },
        { id: 'e2', source: '/reader', sourcePort: 'data', target: '/map', targetPort: 'layers' },
      ],
    })
    await engine.settle()
    expect(read).toEqual([{ city: 'Oslo' }])
  })

  it('hands a host operator rows filtered on their way to it', async () => {
    let read: unknown
    const host: EngineHost = {
      runner: {
        run: async (_doc, options) => {
          read = await options.planner('/big', 'out')
          return { errors: [] } as never
        },
        output: () => undefined,
        idle: async () => undefined,
      },
      layer: d => d as never,
      widget: d => d,
      view: d => d,
    }
    const engine = new Engine(duck, { host, registerFile: async () => undefined })
    await engine.setDoc({
      version: 1,
      name: 'filtered',
      nodes: [
        {
          id: '/cities',
          op: 'sql',
          x: 0,
          y: 0,
          params: { query: 'SELECT unnest([1, 2, 3]) AS n' },
        },
        {
          id: '/big',
          op: 'filter',
          x: 0,
          y: 0,
          params: { mode: 'expression', expression: 'n > 1' },
        },
        { id: '/reader', op: 'RowsTestOp', x: 0, y: 0, params: {} },
        { id: '/map', op: 'deck', x: 0, y: 0, params: { basemap: 'none' } },
      ],
      edges: [
        { id: 'e0', source: '/cities', sourcePort: 'out', target: '/big', targetPort: 'in' },
        {
          id: 'e1',
          source: '/big',
          sourcePort: 'out',
          target: '/reader',
          targetPort: 'par:data',
        },
        { id: 'e2', source: '/reader', sourcePort: 'data', target: '/map', targetPort: 'layers' },
      ],
    })
    await engine.settle()
    expect(read).toEqual([{ n: 2 }, { n: 3 }])
  })

  it('gives a host operator its computed parameters on its first run', async () => {
    const levels: unknown[] = []
    const host: EngineHost = {
      runner: {
        run: async (_doc, options) => {
          levels.push(options.slots.get('reader.data'))
          return { errors: [] } as never
        },
        output: () => undefined,
        idle: async () => undefined,
      },
      layer: d => d as never,
      widget: d => d,
      view: d => d,
    }
    const engine = new Engine(duck, { host, registerFile: async () => undefined })
    const project = (level: number): EditorDoc => ({
      version: 1,
      name: 'computed',
      nodes: [
        { id: 'level', op: 'number', x: 0, y: 0, params: { value: level } },
        {
          id: 'reader',
          op: 'RowsTestOp',
          x: 0,
          y: 0,
          params: { data: { ref: 'level/value' } },
        },
        { id: '/map', op: 'deck', x: 0, y: 0, params: { basemap: 'none' } },
      ],
      edges: [],
    })
    await engine.setDoc(project(3))
    await engine.settle()
    expect(levels).toEqual([3, 3])
    await engine.setDoc(project(4))
    await engine.settle()
    expect(levels).toEqual([3, 3, 4, 4])
  })
})

describe('rows a Code node hands back to the planner', () => {
  beforeAll(() => registerHostOperators())

  /** Opens `project(3)`, then edits it to `project(5)`: the row count of `last` after each. */
  const rowCounts = async (last: string, project: (count: number) => EditorDoc) => {
    const engine = new Engine(duck, {
      host: { runner: new HostRunner(), layer: d => d as never, widget: d => d, view: d => d },
      registerFile: async (name, bytes) => duck.registerText(name, new TextDecoder().decode(bytes)),
    })
    const counts: unknown[] = []
    for (const count of [3, 5]) {
      await engine.setDoc(project(count))
      await engine.settle()
      const relation = engine.runtime.program()?.relations.find(r => r.id === `${last}#data`)
      const rows = relation && (await engine.runtime.relationRows(relation.ref, []))
      counts.push(rows?.length)
    }
    return counts
  }
  const at = { x: 0, y: 0 }
  const drawn: DocNode[] = [
    { ...at, id: 'dots', op: 'scatter', params: { position: '[lng, lat]' } },
    { ...at, id: 'map', op: 'deck', params: { basemap: 'none' } },
  ]
  const drawnFrom = (source: string) => [
    { id: 'rows', source, sourcePort: 'data', target: 'dots', targetPort: 'in' },
    { id: 'layer', source: 'dots', sourcePort: 'out', target: 'map', targetPort: 'layers' },
  ]

  it('draws them when the code reads a query, through more than one Code node', async () => {
    const code = 'return data.flat().map(d => ({ ...d }))'
    const counts = await rowCounts('second', count => ({
      version: 1,
      name: 'chain',
      nodes: [
        {
          ...at,
          id: 'query',
          op: 'sql',
          params: { query: `SELECT range AS lng, range AS lat FROM range(${count})` },
        },
        { ...at, id: 'first', op: 'CodeOp', params: { code } },
        { ...at, id: 'big', op: 'filter', params: { mode: 'expression', expression: 'lng >= 0' } },
        { ...at, id: 'second', op: 'CodeOp', params: { code } },
        ...drawn,
      ],
      edges: [
        { id: 'a', source: 'query', sourcePort: 'out', target: 'first', targetPort: 'par:data' },
        { id: 'b', source: 'first', sourcePort: 'data', target: 'big', targetPort: 'in' },
        { id: 'c', source: 'big', sourcePort: 'out', target: 'second', targetPort: 'par:data' },
        ...drawnFrom('second'),
      ],
    }))
    expect(counts).toEqual([3, 5])
  })

  it('draws them again when only the expression of a filter before the code changes', async () => {
    const counts = await rowCounts('reader', count => ({
      version: 1,
      name: 'expression',
      nodes: [
        {
          ...at,
          id: 'query',
          op: 'sql',
          params: { query: 'SELECT range AS lng, range AS lat FROM range(9)' },
        },
        {
          ...at,
          id: 'few',
          op: 'filter',
          params: { mode: 'expression', expression: `lng < ${count}` },
        },
        { ...at, id: 'reader', op: 'CodeOp', params: { code: 'return data.flat()' } },
        ...drawn,
      ],
      edges: [
        { id: 'a', source: 'query', sourcePort: 'out', target: 'few', targetPort: 'in' },
        { id: 'b', source: 'few', sourcePort: 'out', target: 'reader', targetPort: 'par:data' },
        ...drawnFrom('reader'),
      ],
    }))
    expect(counts).toEqual([3, 5])
  })

  it("draws them when the code is a reference to another node's", async () => {
    const counts = await rowCounts('reader', count => ({
      version: 1,
      name: 'referenced',
      nodes: [
        {
          ...at,
          id: 'source',
          op: 'CodeOp',
          params: {
            code: `return Array.from({ length: ${count} }, (_, i) => ({ lng: i, lat: i }))`,
          },
        },
        { ...at, id: 'reader', op: 'CodeOp', params: { code: { ref: 'source/code' } } },
        ...drawn,
      ],
      edges: drawnFrom('reader'),
    }))
    expect(counts).toEqual([3, 5])
  })
})
