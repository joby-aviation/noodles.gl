import { type EditorDoc, lowerDocument, OPERATOR_INDEX } from '@noodles.gl/planner'
import { beforeAll, describe, expect, it } from 'vitest'
import { validConnection } from '../../../editor/doc-ops'
import { registerHostOperators } from '../../../runtime/host/host-ops'
import { type CoordinateDetection, detectCoordinates, type Row } from './detect-coordinates'
import {
  createImportDoc,
  type DetectedFormat,
  detectFormat,
  detectFormatFromUrl,
  isBinaryFormat,
  isImportable,
  isSidecar,
  sidecarsOf,
} from './import-pipelines'

const basePosition = { x: 100, y: 200 }

function detectRows(rows: Row[]): CoordinateDetection {
  return detectCoordinates(Object.keys(rows[0] ?? {}), rows)
}

const latLng = detectRows([
  { name: 'NYC', Latitude: 40.7, Longitude: -74 },
  { name: 'LDN', Latitude: 51.5, Longitude: -0.1 },
])
const latLngSized = detectRows([
  { lat: 40.7, lng: -74, population: 8_000_000 },
  { lat: 51.5, lng: -0.1, population: 9_000_000 },
])
const wktPoints = detectRows([{ WKT: 'POINT (1 2)' }, { WKT: 'POINT (3 4)' }])
const wktShapes = detectRows([{ geom: 'POLYGON ((0 0, 1 0, 1 1, 0 0))' }])
const noCoordinates = detectRows([{ region: 'North', units: 3 }])

const oddColumns = detectRows([
  { 'Lon (deg)': -74, 'Lat (deg)': 40.7 },
  { 'Lon (deg)': -0.1, 'Lat (deg)': 51.5 },
])

const EMPTY: EditorDoc = { version: 1, name: 'import', nodes: [], edges: [] }

function build(format: DetectedFormat, extra: Partial<Parameters<typeof createImportDoc>[0]> = {}) {
  return createImportDoc({ doc: EMPTY, url: '@/data', format, basePosition, ...extra })
}

/** A document with what an import built, as it would land. */
function landed(built: ReturnType<typeof build>, doc = EMPTY): EditorDoc {
  return { ...doc, nodes: [...doc.nodes, ...built.nodes], edges: [...doc.edges, ...built.edges] }
}

describe('detectFormat', () => {
  it('maps extensions to formats', () => {
    expect(detectFormat('a.csv')).toBe('csv')
    expect(detectFormat('a.tsv')).toBe('tsv')
    expect(detectFormat('a.geojson')).toBe('geojson')
    expect(detectFormat('a.shp')).toBe('shapefile')
    expect(detectFormat('a.parquet')).toBe('geoparquet')
    expect(detectFormat('a.pmtiles')).toBe('pmtiles')
    expect(detectFormat('a.json')).toBe('json')
  })

  it('is case insensitive', () => {
    expect(detectFormat('CITIES.CSV')).toBe('csv')
    expect(detectFormat('Shapes.GeoJSON')).toBe('geojson')
  })

  it('sniffs GeoJSON out of a .json file', () => {
    const fc = JSON.stringify({ type: 'FeatureCollection', features: [] })
    expect(detectFormat('a.json', fc)).toBe('geojson')
    expect(detectFormat('a.json', '[{"lng":1,"lat":2}]')).toBe('json')
  })

  it('falls back to json on unparseable contents', () => {
    expect(detectFormat('a.json', 'not json at all')).toBe('json')
    expect(detectFormat('noextension')).toBe('json')
  })
})

describe('detectFormatFromUrl', () => {
  it('ignores query strings and fragments', () => {
    expect(detectFormatFromUrl('https://x.test/a.csv?token=1')).toBe('csv')
    expect(detectFormatFromUrl('https://x.test/a.tsv?token=1')).toBe('tsv')
    expect(detectFormatFromUrl('https://x.test/a.geojson#frag')).toBe('geojson')
  })

  it('handles relative paths and unparseable urls', () => {
    expect(detectFormatFromUrl('@/local.parquet')).toBe('geoparquet')
    expect(detectFormatFromUrl('::::')).toBe('json')
  })
})

describe('isImportable / isBinaryFormat', () => {
  it('accepts supported extensions only', () => {
    expect(isImportable('a.csv')).toBe(true)
    expect(isImportable('a.pmtiles')).toBe(true)
    expect(isImportable('Parks.ZIP')).toBe(true)
    expect(isImportable('a.png')).toBe(false)
    expect(isImportable('README')).toBe(false)
  })

  it('marks formats that must be read as bytes', () => {
    expect(isBinaryFormat('shapefile')).toBe(true)
    expect(isBinaryFormat('geoparquet')).toBe(true)
    expect(isBinaryFormat('pmtiles')).toBe(true)
    expect(isBinaryFormat('csv')).toBe(false)
    expect(isBinaryFormat('geojson')).toBe(false)
  })
})

describe('createImportDoc', () => {
  beforeAll(() => {
    registerHostOperators()
  })

  const cases: [DetectedFormat, CoordinateDetection?][] = [
    ['csv'],
    ['tsv'],
    ['json'],
    ['geojson'],
    ['shapefile'],
    ['geoparquet'],
    ['pmtiles'],
    ['csv', latLng],
    ['csv', latLngSized],
    ['csv', wktPoints],
    ['csv', wktShapes],
    ['csv', noCoordinates],
    ['csv', oddColumns],
  ]

  it.each(cases)(
    'builds %s (%o) from real operators, parameters and ports',
    (format, detection) => {
      const built = build(format, { detection })
      const doc = landed(built)
      for (const node of built.nodes) {
        const op = OPERATOR_INDEX.get(node.op)
        expect(op, node.op).toBeDefined()
        for (const key of Object.keys(node.params)) {
          expect(
            op?.params.map(p => p.name),
            `${node.op}.${key}`
          ).toContain(key)
        }
      }
      for (const e of built.edges) {
        expect(
          validConnection(
            { ...doc, edges: doc.edges.filter(x => x !== e) },
            e.source,
            e.sourcePort,
            e.target,
            e.targetPort
          ),
          `${e.source}.${e.sourcePort} -> ${e.target}.${e.targetPort}`
        ).toBe(true)
      }
      // A host reader's rows reach DuckDB when it runs; here a stand-in table does
      const hostTable = () => 'SELECT ST_Point(0, 0) AS geom, 0.0 AS lng, 0.0 AS lat'
      expect(lowerDocument(doc, { hostTable }).errors).toEqual([])
    }
  )

  it('draws lat / lng columns as points, framed on the data', () => {
    const { nodes, viewState, newDeck } = build('csv', { detection: latLng })
    expect(nodes.map(n => n.op)).toEqual(['deck', 'file', 'scatter'])
    expect(nodes[1].params).toEqual({ url: '@/data', format: 'csv' })
    expect(nodes[2].params).toMatchObject({ position: '[Longitude, Latitude]', radiusScale: 16 })
    expect(newDeck).toBe(true)
    expect(viewState?.latitude).toBeGreaterThan(40)
    expect(nodes[0].params).toMatchObject({ latitude: viewState?.latitude })
  })

  it('sizes points by an obvious numeric column, by area', () => {
    const scatter = build('csv', { detection: latLngSized }).nodes.find(n => n.op === 'scatter')
    expect(scatter?.params.radius).toMatch(
      /sqrt\(max\(0\.0, \(population - 8000000\) \/ 1000000\)\)/
    )
  })

  it('renames columns the expression language cannot name, in SQL', () => {
    const { nodes } = build('csv', { detection: oddColumns })
    expect(nodes.find(n => n.op === 'sql')?.params.query).toBe(
      'SELECT *, "Lon (deg)" AS __lng, "Lat (deg)" AS __lat FROM {{input0}}'
    )
    expect(nodes.find(n => n.op === 'scatter')?.params.position).toBe('[__lng, __lat]')
  })

  it('reads WKT points and shapes in DuckDB spatial', () => {
    const points = build('csv', { detection: wktPoints }).nodes.find(n => n.op === 'sql')
    expect(points?.params.query).toContain('ST_X(TRY(ST_GeomFromText("WKT")))')
    const shapes = build('csv', { detection: wktShapes })
    expect(shapes.nodes.map(n => n.op)).toEqual([
      'deck',
      'file',
      'sql',
      'geojson',
      'polygon',
      'path',
      'scatter',
    ])
  })

  it('reads shapefiles and GeoParquet with DuckDB spatial and draws their features', () => {
    const shp = build('shapefile')
    expect(shp.nodes.map(n => n.op)).toEqual(['deck', 'geojson', 'polygon', 'path', 'scatter'])
    const parquet = build('geoparquet')
    const reader = parquet.nodes.find(n => n.op === 'sql')
    expect(String(reader?.params.query)).toContain('read_parquet(')
    expect(parquet.edges).toContainEqual(
      expect.objectContaining({ source: reader?.id, sourcePort: 'out', targetPort: 'in' })
    )
  })

  it('fits the camera to the rows when nothing gave bounds', () => {
    const { nodes, edges } = build('csv')
    const bbox = nodes.find(n => n.op === 'fit-bounds')
    // Fit to the same position the points draw at
    expect(bbox?.params.position).toBe(nodes.find(n => n.op === 'scatter')?.params.position)
    expect(edges).toContainEqual(
      expect.objectContaining({
        source: bbox?.id,
        sourcePort: 'viewState',
        targetPort: 'viewState',
      })
    )
  })

  it("adds layers to the document's deck after the ones it draws", () => {
    const first = build('csv', { detection: latLng })
    const doc = landed(first)
    const second = createImportDoc({ doc, url: '@/more', format: 'geojson', basePosition })
    expect(second.newDeck).toBe(false)
    expect(second.nodes.some(n => n.op === 'deck')).toBe(false)
    expect(second.edges.filter(e => e.targetPort === 'layers').map(e => e.index)).toEqual([1, 2, 3])
    // Names stay unique across imports
    const names = landed(second, doc).nodes.map(n => n.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('keeps a PMTiles reader on its own', () => {
    expect(build('pmtiles').nodes.map(n => n.op)).toEqual(['pmtiles'])
  })
})

describe('createImportDoc layout', () => {
  // What a new project, and so a Quick Start, opens with: a deck alone at the origin
  const fresh: EditorDoc = {
    ...EMPTY,
    nodes: [{ id: 'deck', op: 'deck', name: 'deck', x: 0, y: 0, params: {} }],
  }
  // The center of the window, where Quick Start and the Import Data dialog put an import
  const center = { x: 300, y: 200 }
  const deckOf = (doc: EditorDoc) => doc.nodes.find(n => n.op === 'deck')
  const xs = (built: { nodes: { op: string; x: number }[] }) =>
    built.nodes.filter(n => n.op !== 'deck').map(n => n.x)
  const ys = (built: { nodes: { op: string; y: number }[] }) =>
    built.nodes.filter(n => n.op !== 'deck').map(n => n.y)
  const geojson = (doc: EditorDoc, basePosition = center) =>
    createImportDoc({ doc, url: '@/a.geojson', format: 'geojson', basePosition })

  it.each<[DetectedFormat, CoordinateDetection | undefined]>([
    ['csv', latLng],
    ['csv', wktShapes],
    ['geojson', undefined],
    ['geoparquet', undefined],
  ])('puts a new deck a column right of every node it builds (%s)', (format, detection) => {
    const built = build(format, { detection })
    const deck = deckOf(landed(built))
    expect(Math.max(...xs(built)) + 350).toBe(deck?.x)
  })

  it("reads into the project's deck from the left when the base is right of it", () => {
    const built = geojson(fresh)
    expect(built.nodes.map(n => [n.op, n.x, n.y])).toEqual([
      ['geojson', -650, 160],
      ['polygon', -350, 0],
      ['path', -350, 160],
      ['scatter', -350, 320],
    ])
    expect(deckOf(fresh)).toMatchObject({ x: 0, y: 0 })
  })

  it('stacks a second import below the first, both left of the deck', () => {
    const first = geojson(fresh)
    const second = geojson(landed(first, fresh))
    expect(xs(second)).toEqual(xs(first))
    // Below the first import's lowest node, as tall as a node is assumed, and a gap
    expect(Math.min(...ys(second))).toBe(Math.max(...ys(first)) + 180 + 80)
  })

  it('moves below a node in the way, by the size the network draws it at', () => {
    const doc: EditorDoc = {
      ...fresh,
      nodes: [...fresh.nodes, { id: 'tall', op: 'code', x: -400, y: -50, params: {} }],
    }
    const built = createImportDoc({
      doc,
      url: '@/data',
      format: 'csv',
      basePosition: center,
      detection: latLng,
      nodeSize: id => (id === 'tall' ? { w: 300, h: 600 } : undefined),
    })
    expect(Math.min(...ys(built))).toBe(-50 + 600 + 80)
    expect(built.nodes.find(n => n.op === 'scatter')?.x).toBe(-350)
  })

  it('keeps a PMTiles reader where it was put, since it draws in no deck', () => {
    const built = createImportDoc({
      doc: fresh,
      url: '@/tiles.pmtiles',
      format: 'pmtiles',
      basePosition: center,
    })
    expect(built.nodes.map(n => [n.op, n.x, n.y])).toEqual([['pmtiles', 300, 200]])
  })

  it('keeps the base position when it already reads into the deck', () => {
    const doc: EditorDoc = { ...EMPTY, nodes: [{ ...fresh.nodes[0], x: 2000 }] }
    const built = geojson(doc, { x: 0, y: 0 })
    expect(xs(built)).toEqual([0, 300, 300, 300])
    expect(ys(built)).toEqual([0, -160, 0, 160])
  })
})

describe('shapefile sidecars', () => {
  const files = [
    { name: 'Places.shp' },
    { name: 'Places.SHX' },
    { name: 'places.dbf' },
    { name: 'Places.prj' },
    { name: 'roads.dbf' },
    { name: 'notes.txt' },
  ]

  it('are the files picked with a .shp under its name', () => {
    expect(sidecarsOf('Places.shp', files).map(f => f.name)).toEqual([
      'Places.SHX',
      'places.dbf',
      'Places.prj',
    ])
  })

  it('are copied rather than imported, while a file of another name is not one', () => {
    expect(files.filter(f => isSidecar(f, files)).map(f => f.name)).toEqual([
      'Places.SHX',
      'places.dbf',
      'Places.prj',
    ])
  })
})
