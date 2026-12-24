// The engine's bridge from host operators to the planner: rows into DuckDB, layers to deck.
import { type EditorDoc, registerOperator } from '@noodles.gl/planner'
import { beforeAll, describe, expect, it } from 'vitest'
import { type NodeDuck, openNodeDuck } from './__tests__/duckdb-node'
import { Engine, type EngineHost } from './engine'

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
