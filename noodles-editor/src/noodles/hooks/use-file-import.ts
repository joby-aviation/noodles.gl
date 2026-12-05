import { useReactFlow } from '@xyflow/react'
import { useCallback } from 'react'
import { docStore } from '../../editor/doc-store'
import { projectSettled } from '../../editor/project-open'
import { getRenderSurfaceSize } from '../../render/render-surface-size'
import { analytics } from '../../utils/analytics'
import { debugUI } from '../../utils/debug'
import {
  type CoordinateDetection,
  detectFileCoordinates,
  rowCountBucket,
} from '../components/tools/detect-coordinates'
import {
  createImportDoc,
  type DetectedFormat,
  detectFormat,
  detectFormatFromUrl,
  extensionOf,
  isBinaryFormat,
  sidecarsOf,
} from '../components/tools/import-pipelines'
import { fileFromZip, ZipImportError } from '../components/tools/zip-import'
import { useFileSystemStore } from '../filesystem-store'
import { writeAsset } from '../storage'
import { projectScheme } from '../utils/filesystem'

// Shared import behaviour for the Import Data dialog and for dropping a file onto
// the canvas: copy the file into the project, scaffold a pipeline for its format,
// then select and frame the source node so it is clear what to edit next.

export interface FileImportResult {
  format: DetectedFormat
  detection?: CoordinateDetection
}

interface UseFileImportOptions {
  // Where to place the pipeline, in flow coordinates
  getBasePosition: (event?: { clientX: number; clientY: number }) => { x: number; y: number }
  onImported?: (format: DetectedFormat) => void
}

export function useFileImport({ getBasePosition, onImported }: UseFileImportOptions) {
  const { fitView, getNode } = useReactFlow()

  const addPipeline = useCallback(
    (
      url: string,
      format: DetectedFormat,
      basePosition: { x: number; y: number },
      detection?: CoordinateDetection
    ) => {
      const store = docStore()
      const built = createImportDoc({
        doc: store.get().doc,
        url,
        format,
        basePosition,
        detection,
        // Fit to the surface the renderer draws to, as BoundingBoxOp does
        mapSize: getRenderSurfaceSize(),
        nodeSize: id => {
          const measured = getNode(id)?.measured
          return measured?.width && measured.height
            ? { w: measured.width, h: measured.height }
            : undefined
        },
      })
      store.edit(d => {
        d.nodes.push(...built.nodes)
        d.edges.push(...built.edges)
        // A deck already there turns to the data, unless its camera is wired to something
        const deck = d.nodes.find(n => n.id === built.deckId)
        const driven = d.edges.some(e => e.target === built.deckId && e.targetPort === 'viewState')
        if (deck && built.viewState && !built.newDeck && !driven) {
          Object.assign(deck.params, { ...built.viewState, pitch: 0, bearing: 0 })
        }
      })
      store.set({ selection: [built.primaryNodeId] })
      requestAnimationFrame(() => {
        fitView({ nodes: built.nodes.map(n => ({ id: n.id })), duration: 300, padding: 0.3 })
      })
    },
    [fitView, getNode]
  )

  const importFile = useCallback(
    async (
      picked: File,
      basePosition: { x: number; y: number },
      source: string,
      // The other files picked or dropped with it: a shapefile's .shx, .dbf, .prj, .cpg
      siblings: File[] = []
    ): Promise<FileImportResult> => {
      const fileType = extensionOf(picked.name) || 'unknown'
      // A zip is imported as what it holds: a shapefile as GeoJSON, or its one data file
      let file = picked
      let analyticsTracked = false
      // What the import was trying to read, for failures: the zip itself until it is opened
      const attemptedFormat = () =>
        file === picked && fileType === 'zip' ? 'zip' : detectFormat(file.name)

      try {
        // A project still opening, or a new one moving to browser storage, gets the file once
        // it is done, so the file lands where the editor's document reads it
        await projectSettled()
        const { currentProjectName, activeStorageType } = useFileSystemStore.getState()
        if (!currentProjectName) {
          analytics.track('file_import_failed', {
            fileType,
            attemptedFormat: attemptedFormat(),
            reason: 'no_project',
            source,
            fileSize: picked.size,
          })
          analyticsTracked = true
          throw new Error('The project is still opening. Try the import again in a moment.')
        }

        if (fileType === 'zip') {
          try {
            file = await fileFromZip(picked)
          } catch (error) {
            if (!(error instanceof ZipImportError)) throw error
            analytics.track('file_import_failed', {
              fileType,
              attemptedFormat: 'zip',
              reason: error.reason,
              source,
              fileSize: picked.size,
            })
            analyticsTracked = true
            throw error
          }
          debugUI('Unzipped %s to %s', picked.name, file.name)
        }

        // Binary formats have to round-trip as a Blob; reading them as text corrupts them
        const probableFormat = detectFormat(file.name)
        if (probableFormat === 'shapefile') {
          // Copied first, under the .shp's own name, which is where the engine looks for them
          const sidecars = sidecarsOf(file.name, siblings)
          if (!sidecars.some(f => extensionOf(f.name) === 'shx')) {
            analytics.track('file_import_failed', {
              fileType,
              attemptedFormat: probableFormat,
              reason: 'missing_sidecar',
              source,
              fileSize: picked.size,
            })
            analyticsTracked = true
            throw new Error(
              `${file.name} needs the .shx beside it: import the .shp, .shx and .dbf together`
            )
          }
          const stem = file.name.slice(0, -'.shp'.length)
          for (const sidecar of sidecars) {
            const name = `${stem}.${extensionOf(sidecar.name)}`
            const written = await writeAsset(activeStorageType, currentProjectName, name, sidecar)
            if (!written.success) {
              throw new Error(written.error?.message || `Failed to write file: ${name}`)
            }
          }
        }
        const binary = isBinaryFormat(probableFormat)
        const contents = binary ? file : await file.text()

        const result = await writeAsset(activeStorageType, currentProjectName, file.name, contents)
        if (!result.success) {
          analytics.track('file_import_failed', {
            fileType,
            attemptedFormat: probableFormat,
            reason: 'write_failed',
            source,
            fileSize: picked.size,
          })
          analyticsTracked = true
          throw new Error(result.error?.message || `Failed to write file: ${file.name}`)
        }

        debugUI('File imported: %s', file.name)
        const format = binary ? probableFormat : detectFormat(file.name, contents as string)
        const detection = binary ? undefined : detectFileCoordinates(format, contents as string)
        addPipeline(projectScheme + file.name, format, basePosition, detection)

        analytics.track('file_imported', {
          fileType,
          fileFormat: format,
          source,
          fileSize: picked.size,
        })
        analytics.track('data_imported', { source, format })
        // Tabular files only: GeoJSON always has geometry, so detection says nothing there
        if (detection && detection.kind !== 'geojson') {
          analytics.track('coordinates_detected', {
            source,
            fileFormat: format,
            detected: detection.kind !== 'none',
            method: detection.kind,
            reason: detection.kind === 'none' ? detection.reason : undefined,
            sizedByColumn: 'sizeColumn' in detection && detection.sizeColumn !== undefined,
            rowCountBucket: rowCountBucket(detection.rowCount),
          })
        }
        onImported?.(format)
        return { format, detection }
      } catch (error) {
        // Only track unknown failures if we haven't already tracked this error
        if (!analyticsTracked) {
          analytics.track('file_import_failed', {
            fileType,
            attemptedFormat: attemptedFormat(),
            reason: 'unknown',
            source,
            fileSize: picked.size,
          })
        }
        throw error
      }
    },
    [addPipeline, onImported]
  )

  const importUrl = useCallback(
    (url: string, source: string, format = detectFormatFromUrl(url)) => {
      addPipeline(url, format, getBasePosition())
      // Don't track success here - FileOp will load the URL asynchronously and may fail
      // We can't know if the import succeeded until FileOp actually fetches and parses the data
      analytics.track('data_imported', { source, format })
      onImported?.(format)
      return format
    },
    [addPipeline, getBasePosition, onImported]
  )

  return { importFile, importUrl }
}
