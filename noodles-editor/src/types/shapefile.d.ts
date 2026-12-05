// Minimal ambient type declarations for shapefile (mbostock), the part zip import uses.
// Uses the GeoJSON namespace provided by @types/geojson.
declare module 'shapefile' {
  /** A shapefile and its dBASE table as one feature collection, with its bbox. */
  export function read(
    shp: ArrayBuffer | Uint8Array,
    dbf?: ArrayBuffer | Uint8Array | null,
    options?: { encoding?: string }
  ): Promise<GeoJSON.FeatureCollection & { bbox?: [number, number, number, number] }>
}
