import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
// parks-shapefile.zip: three park polygons in WGS84, with .shx, .dbf, .prj and .cpg.
// parks-svy21.zip: the same parks in Singapore's SVY21 grid, in a folder, with __MACOSX junk.
import wgs84Url from './__fixtures__/zip-import/parks-shapefile.zip?url'
import svy21Url from './__fixtures__/zip-import/parks-svy21.zip?url'
import { detectFileCoordinates } from './detect-coordinates'
import { detectFormat } from './import-pipelines'
import { encodingOf, fileFromZip, ZipImportError } from './zip-import'

async function fixture(url: string, name: string): Promise<File> {
  const res = await fetch(url)
  return new File([await res.arrayBuffer()], name)
}

async function zipOf(name: string, files: Record<string, string>): Promise<File> {
  const zip = new JSZip()
  for (const [path, text] of Object.entries(files)) zip.file(path, text)
  const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  return new File([bytes], name)
}

async function failure(file: File): Promise<ZipImportError> {
  const error = await fileFromZip(file).then(
    () => undefined,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(ZipImportError)
  return error as ZipImportError
}

type Polygon = { type: 'Polygon'; coordinates: number[][][] }
const ringBounds = (geometry: Polygon) => {
  const ring = geometry.coordinates[0]
  const xs = ring.map(p => p[0])
  const ys = ring.map(p => p[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

const PARKS = [
  { name: 'Botanic Gardens', area_ha: 82, box: [103.812, 1.307, 103.818, 1.322] },
  { name: 'Fort Canning', area_ha: 18, box: [103.843, 1.293, 103.848, 1.297] },
  { name: 'East Coast', area_ha: 185, box: [103.9, 1.297, 103.94, 1.306] },
]

describe('fileFromZip: zipped shapefiles', () => {
  it('turns a zipped shapefile into GeoJSON with its attributes', async () => {
    const file = await fileFromZip(await fixture(wgs84Url, 'parks.zip'))
    expect(file.name).toBe('parks.geojson')
    const text = await file.text()
    expect(detectFormat(file.name, text)).toBe('geojson')
    const collection = JSON.parse(text)
    expect(collection.type).toBe('FeatureCollection')
    expect(collection.features).toHaveLength(3)
    collection.features.forEach((feature: { properties: object; geometry: Polygon }, i: number) => {
      expect(feature.properties).toEqual({ name: PARKS[i].name, area_ha: PARKS[i].area_ha })
      expect(feature.geometry.type).toBe('Polygon')
      ringBounds(feature.geometry).forEach((v, j) => {
        expect(v).toBeCloseTo(PARKS[i].box[j], 9)
      })
    })
  })

  it('reprojects a projected shapefile to lng/lat from its .prj', async () => {
    const file = await fileFromZip(await fixture(svy21Url, 'parks-svy21.zip'))
    // Found in its folder; __MACOSX/._parks-svy21.shp is not a second shapefile
    expect(file.name).toBe('parks-svy21.geojson')
    const collection = JSON.parse(await file.text())
    expect(collection.features).toHaveLength(3)
    collection.features.forEach((feature: { properties: object; geometry: Polygon }, i: number) => {
      expect(feature.properties).toEqual({ name: PARKS[i].name, area_ha: PARKS[i].area_ha })
      ringBounds(feature.geometry).forEach((v, j) => {
        expect(v).toBeCloseTo(PARKS[i].box[j], 6)
      })
    })
  })

  it('gives the import pipeline bounds to frame the map on', async () => {
    const file = await fileFromZip(await fixture(svy21Url, 'parks-svy21.zip'))
    const detection = detectFileCoordinates('geojson', await file.text())
    expect(detection?.kind).toBe('geojson')
    if (detection?.kind !== 'geojson') return
    expect(detection.rowCount).toBe(3)
    expect(detection.bounds.west).toBeCloseTo(103.812, 5)
    expect(detection.bounds.east).toBeCloseTo(103.94, 5)
    expect(detection.bounds.south).toBeCloseTo(1.293, 5)
    expect(detection.bounds.north).toBeCloseTo(1.322, 5)
  })

  it('reads a shapefile without a .dbf, with empty properties', async () => {
    const source = await JSZip.loadAsync(await (await fixture(wgs84Url, 'parks.zip')).arrayBuffer())
    source.remove('parks.dbf')
    const zip = new File([await source.generateAsync({ type: 'arraybuffer' })], 'parks.zip')
    const collection = JSON.parse(await (await fileFromZip(zip)).text())
    expect(collection.features).toHaveLength(3)
    expect(collection.features[0].properties).toEqual({})
  })

  // NTF (Paris): longitudes from the Paris meridian, 2.33722917° east of Greenwich
  const paris = (unit: string) =>
    'GEOGCS["GCS_NTF_Paris",DATUM["D_NTF",SPHEROID["Clarke_1880_IGN",6378249.2,293.4660212936269]],' +
    `PRIMEM["Paris",2.33722917],${unit}]`
  const westWith = async (prj: string) => {
    const source = await JSZip.loadAsync(await (await fixture(wgs84Url, 'parks.zip')).arrayBuffer())
    source.file('parks.prj', prj)
    const zip = new File([await source.generateAsync({ type: 'arraybuffer' })], 'parks.zip')
    const collection = JSON.parse(await (await fileFromZip(zip)).text())
    return ringBounds(collection.features[0].geometry)[0]
  }

  it('converts a geographic CRS on another prime meridian to WGS84', async () => {
    const west = await westWith(paris('UNIT["Degree",0.0174532925199433]'))
    // Within the few metres the NTF datum shift moves it
    expect(west).toBeCloseTo(103.812 + 2.33722917, 3)
  })

  it('reads a geographic CRS in grads', async () => {
    // The fixture's numbers read as grads east of Paris: 103.812 grad is 93.4308°
    const west = await westWith(paris('UNIT["Grad",0.01570796326794897]'))
    expect(west).toBeCloseTo(103.812 * 0.9 + 2.33722917, 3)
  })

  it('stops reading a zip that expands past its budget', async () => {
    // A megabyte of one character compresses to about a kilobyte
    const zip = await zipOf('bomb.zip', { 'rows.csv': 'a'.repeat(1024 * 1024) })
    expect(zip.size).toBeLessThan(16 * 1024)
    const error = await fileFromZip(zip, { maxExpandedBytes: 64 * 1024 }).then(
      () => undefined,
      (e: unknown) => e
    )
    expect(error).toBeInstanceOf(ZipImportError)
    expect((error as ZipImportError).reason).toBe('zip_too_large')
    expect((error as ZipImportError).message).toContain('rows.csv')
  })

  it('counts every part of a shapefile against the budget', async () => {
    const zip = await fixture(wgs84Url, 'parks.zip')
    // The .shp alone is about 500 bytes
    const error = await fileFromZip(zip, { maxExpandedBytes: 600 }).then(
      () => undefined,
      (e: unknown) => e
    )
    expect((error as ZipImportError).reason).toBe('zip_too_large')
  })

  it('names the shapefiles when a zip holds more than one', async () => {
    const error = await failure(
      await zipOf('layers.zip', { 'roads.shp': 'x', 'rivers.shp': 'y', 'rivers.dbf': 'z' })
    )
    expect(error.reason).toBe('zip_multiple_files')
    expect(error.message).toContain('2 shapefiles')
    expect(error.message).toContain('roads.shp')
    expect(error.message).toContain('rivers.shp')
  })

  it('says when the .shp cannot be read', async () => {
    const error = await failure(await zipOf('broken.zip', { 'broken.shp': 'not a shapefile' }))
    expect(error.reason).toBe('zip_shapefile_unreadable')
    expect(error.message).toContain('broken.shp')
  })
})

describe('fileFromZip: other contents', () => {
  it('imports the one CSV a zip holds, under its own name', async () => {
    const csv = 'name,lat,lng\nA,1.3,103.8\n'
    const file = await fileFromZip(
      await zipOf('cities.zip', { 'data/cities.csv': csv, 'data/README.txt': 'about' })
    )
    expect(file.name).toBe('cities.csv')
    expect(await file.text()).toBe(csv)
  })

  it('imports the one GeoJSON a zip holds', async () => {
    const geojson = JSON.stringify({ type: 'FeatureCollection', features: [] })
    const file = await fileFromZip(await zipOf('shapes.zip', { 'shapes.geojson': geojson }))
    expect(file.name).toBe('shapes.geojson')
    expect(await file.text()).toBe(geojson)
  })

  it('names the data files when there are several', async () => {
    const error = await failure(await zipOf('two.zip', { 'a.csv': 'x', 'b.json': '[]' }))
    expect(error.reason).toBe('zip_multiple_files')
    expect(error.message).toContain('a.csv, b.json')
  })

  it('names what it found and what is supported when nothing is readable', async () => {
    const error = await failure(
      await zipOf('misc.zip', { 'notes.txt': 'x', 'photo.png': 'y', '.DS_Store': 'z' })
    )
    expect(error.reason).toBe('zip_no_supported_file')
    expect(error.message).toContain('notes.txt, photo.png')
    expect(error.message).not.toContain('.DS_Store')
    expect(error.message).toContain('shapefile')
    expect(error.message).toContain('CSV')
  })

  it('says when the zip is empty', async () => {
    const error = await failure(await zipOf('empty.zip', { '__MACOSX/._x': 'junk' }))
    expect(error.reason).toBe('zip_empty')
  })

  it('says when the file is not a zip', async () => {
    const error = await failure(new File(['hello'], 'fake.zip'))
    expect(error.reason).toBe('zip_unreadable')
    expect(error.message).toContain('fake.zip')
  })
})

describe('encodingOf', () => {
  it('reads a .cpg as a TextDecoder label', () => {
    expect(encodingOf('UTF-8\n')).toBe('utf-8')
    expect(encodingOf('65001')).toBe('utf-8')
    expect(encodingOf('1251')).toBe('windows-1251')
    expect(encodingOf('ISO-8859-1')).toBe('windows-1252')
  })

  it("falls back to dBASE's default", () => {
    expect(encodingOf(undefined)).toBe('windows-1252')
    expect(encodingOf('')).toBe('windows-1252')
    expect(encodingOf('not-an-encoding')).toBe('windows-1252')
  })
})
