import JSZip from 'jszip'
import proj4 from 'proj4'
import { read as readShapefile } from 'shapefile'
import { extensionOf } from './import-pipelines'

// A .zip is how GIS data is most often shared: a shapefile's .shp, .shx, .dbf and .prj in one
// file. The zip is opened in the browser and what it holds imported as the file it would be on
// its own: a shapefile becomes GeoJSON in lng/lat, so it is detected and framed like one, and a
// single CSV, TSV, JSON or GeoJSON file is imported as it is.

/** Formats a zip may hold on their own, imported as if picked directly. */
const ZIPPED_FORMATS = ['csv', 'tsv', 'json', 'geojson']

/** Why a zip could not be imported, for `file_import_failed`. */
export type ZipFailReason =
  | 'zip_unreadable'
  | 'zip_empty'
  | 'zip_no_supported_file'
  | 'zip_multiple_files'
  | 'zip_shapefile_unreadable'
  | 'zip_unknown_projection'

export class ZipImportError extends Error {
  constructor(
    readonly reason: ZipFailReason,
    message: string
  ) {
    super(message)
    this.name = 'ZipImportError'
  }
}

const SUPPORTED =
  'A zip can hold a shapefile (.shp with its .dbf and .prj), or one CSV, TSV, JSON or GeoJSON file.'

/** A list of names for a message, cut short past a few. */
function listed(names: string[], max = 4): string {
  const shown = names.slice(0, max).join(', ')
  return names.length > max ? `${shown} and ${names.length - max} more` : shown
}

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const stemOf = (path: string) => {
  const ext = extensionOf(path)
  return ext ? path.slice(0, -ext.length - 1) : path
}

/** The files in a zip, without folders and the metadata macOS and Windows add. */
function filesIn(zip: JSZip): JSZip.JSZipObject[] {
  return Object.values(zip.files).filter(entry => {
    if (entry.dir) return false
    if (entry.name.startsWith('__MACOSX/')) return false
    const name = basename(entry.name)
    return !name.startsWith('.') && name !== 'Thumbs.db' && name !== 'desktop.ini'
  })
}

/**
 * What a zip holds, as a file to import in its place: GeoJSON for a shapefile, else the one
 * data file in it. Throws a ZipImportError naming what was found when it holds neither.
 */
export async function fileFromZip(zipFile: File): Promise<File> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(await zipFile.arrayBuffer())
  } catch {
    throw new ZipImportError(
      'zip_unreadable',
      `${zipFile.name} could not be opened as a zip. ${SUPPORTED}`
    )
  }
  const files = filesIn(zip)
  if (files.length === 0) {
    throw new ZipImportError('zip_empty', `${zipFile.name} is empty. ${SUPPORTED}`)
  }

  const shapefiles = files.filter(f => extensionOf(f.name) === 'shp')
  if (shapefiles.length > 1) {
    throw new ZipImportError(
      'zip_multiple_files',
      `${zipFile.name} holds ${shapefiles.length} shapefiles (${listed(shapefiles.map(f => basename(f.name)))}). ` +
        'Unzip it and import one .shp at a time, with its .shx and .dbf.'
    )
  }
  if (shapefiles.length === 1) return shapefileToGeoJson(zipFile.name, shapefiles[0], files)

  const data = files.filter(f => ZIPPED_FORMATS.includes(extensionOf(f.name)))
  if (data.length === 1) {
    const [entry] = data
    return new File([await entry.async('arraybuffer')], basename(entry.name))
  }
  if (data.length > 1) {
    throw new ZipImportError(
      'zip_multiple_files',
      `${zipFile.name} holds ${data.length} data files (${listed(data.map(f => basename(f.name)))}). ` +
        'Unzip it and import them one at a time.'
    )
  }
  throw new ZipImportError(
    'zip_no_supported_file',
    `${zipFile.name} holds nothing Noodles can read (found ${listed(files.map(f => basename(f.name)))}). ${SUPPORTED}`
  )
}

/** A shapefile's features as a GeoJSON file in lng/lat, named after the .shp. */
async function shapefileToGeoJson(
  zipName: string,
  shp: JSZip.JSZipObject,
  files: JSZip.JSZipObject[]
): Promise<File> {
  // Its other files share its path, in any letter case: parks.shp, parks.DBF
  const stem = stemOf(shp.name).toLowerCase()
  const part = (ext: string) =>
    files.find(f => extensionOf(f.name) === ext && stemOf(f.name).toLowerCase() === stem)
  const dbf = part('dbf')
  const prj = part('prj')
  const cpg = part('cpg')

  let collection: Awaited<ReturnType<typeof readShapefile>>
  try {
    collection = await readShapefile(
      await shp.async('uint8array'),
      dbf ? await dbf.async('uint8array') : null,
      { encoding: encodingOf(cpg ? await cpg.async('string') : undefined) }
    )
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : ''
    throw new ZipImportError(
      'zip_shapefile_unreadable',
      `The shapefile ${basename(shp.name)} in ${zipName} could not be read${detail}.`
    )
  }

  const toLngLat = projectionOf(prj ? await prj.async('string') : undefined, collection, zipName)
  const features = collection.features.map(feature => ({
    type: 'Feature' as const,
    properties: feature.properties ?? {},
    geometry: toLngLat ? reprojectGeometry(feature.geometry, toLngLat) : feature.geometry,
  }))
  const text = JSON.stringify({ type: 'FeatureCollection', features })
  return new File([text], `${basename(stemOf(shp.name))}.geojson`, {
    type: 'application/geo+json',
  })
}

/** The .cpg's character encoding as TextDecoder names it; dBASE's default without one. */
export function encodingOf(cpg: string | undefined): string {
  const label = cpg?.trim()
  if (label) {
    // ANSI code pages are written as their number: 1252, 65001 for UTF-8
    const named = label === '65001' ? 'utf-8' : /^\d+$/.test(label) ? `windows-${label}` : label
    try {
      return new TextDecoder(named).encoding
    } catch {}
  }
  return 'windows-1252'
}

type Project = (point: number[]) => number[]

/**
 * How to bring a shapefile's coordinates to lng/lat, from its .prj: nothing when they are
 * already longitudes and latitudes.
 */
function projectionOf(
  prj: string | undefined,
  collection: GeoJSON.FeatureCollection,
  zipName: string
): Project | undefined {
  const wkt = prj?.trim()
  const looksLngLat = () => {
    const bbox = collection.bbox
    return !bbox || (bbox[0] >= -180 && bbox[1] >= -90 && bbox[2] <= 180 && bbox[3] <= 90)
  }
  if (!wkt) {
    if (looksLngLat()) return undefined
    throw new ZipImportError(
      'zip_unknown_projection',
      `The shapefile in ${zipName} has no .prj, and its coordinates are not longitudes and latitudes. Add its .prj to the zip.`
    )
  }
  let converter: proj4.Converter
  try {
    converter = proj4(wkt, 'EPSG:4326')
    // Any geographic CRS is lng/lat already, within the metres a datum shift moves it
    if ((proj4.Proj(wkt) as { projName?: string }).projName === 'longlat') return undefined
  } catch {
    if (looksLngLat()) return undefined
    const name = /^\w+\["([^"]+)"/.exec(wkt)?.[1]
    throw new ZipImportError(
      'zip_unknown_projection',
      `The projection of the shapefile in ${zipName}${name ? ` (${name})` : ''} is not one Noodles can convert to longitude and latitude.`
    )
  }
  return point => {
    const [x, y] = converter.forward([point[0], point[1]])
    return point.length > 2 ? [x, y, ...point.slice(2)] : [x, y]
  }
}

function reprojectGeometry(geometry: GeoJSON.Geometry, project: Project): GeoJSON.Geometry {
  // Null geometries (a record with no shape) pass through as they are
  if (!geometry) return geometry
  switch (geometry.type) {
    case 'Point':
      return { ...geometry, coordinates: project(geometry.coordinates) }
    case 'MultiPoint':
    case 'LineString':
      return { ...geometry, coordinates: geometry.coordinates.map(project) }
    case 'MultiLineString':
    case 'Polygon':
      return { ...geometry, coordinates: geometry.coordinates.map(line => line.map(project)) }
    case 'MultiPolygon':
      return {
        ...geometry,
        coordinates: geometry.coordinates.map(poly => poly.map(line => line.map(project))),
      }
    case 'GeometryCollection':
      return {
        ...geometry,
        geometries: geometry.geometries.map(g => reprojectGeometry(g, project)),
      }
  }
}
