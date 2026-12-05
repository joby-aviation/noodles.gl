// Opening the project the route names, as one state: opening, open, not found or failed.
//
// Each open takes a token, and an open that a later one overtook drops its result, so the
// project that ends up open is the one the URL shows. The folder, the storage type and the
// document change together, and only once the document has loaded: an open that fails leaves
// the previous project as it was, so autosave can't write it under the new project's name.
//
// A save that moves the document to a new route (the first save of an example or new project,
// Save As, Rename) opens that route with the document already in the editor: the route change
// that follows doesn't read it back from disk, which would drop undo history and selection.
//
// A new project starts in memory. Once it has something in it, it moves to this browser's own
// storage (OPFS) under a name of its own, so it is kept without the user picking a folder.

import type { EditorDoc } from '@noodles.gl/planner'
import { create } from 'zustand'
import type { ProjectOpenProblem } from '../noodles/components/project-not-found-dialog'
import { useFileSystemStore } from '../noodles/filesystem-store'
import { getKeysStore, type KeysConfig, keysProjectId } from '../noodles/keys-store'
import newProjectJSON from '../noodles/new.json'
import {
  copyExampleAssetsToMemory,
  copyMemoryDataToDirectory,
  load,
  openFailureReason,
  save,
} from '../noodles/storage'
import { directoryHandleCache } from '../noodles/utils/directory-handle-cache'
import { getOPFSRoot, type StorageType } from '../noodles/utils/filesystem'
import { memoryProjectStore } from '../noodles/utils/memory-project-store'
import type { NoodlesProjectJSON } from '../noodles/utils/serialization'
import { expandTimelineIfAnimated } from '../noodles/utils/timeline-panel'
import { analytics } from '../utils/analytics'
import { docStore } from './doc-store'
import { resetTimelinePanel } from './doc-timeline'
import { loadDoc } from './load-doc'
import { getUIStore } from './ui-store'

const exampleProjectUrls = import.meta.glob('../examples/**/noodles.json', {
  eager: true,
  query: '?url',
  import: 'default',
}) as Record<string, string>

export type RoutePrefix = '/projects' | '/examples'

// Why a project didn't open: missing, or a remembered folder whose permission the browser reset
export interface OpenProblem {
  reason: ProjectOpenProblem
  directoryHandle?: FileSystemDirectoryHandle
}

/** `route` is the path the open is for, e.g. `/projects/flights`. */
export type ProjectOpenState =
  | { status: 'idle' }
  | { status: 'opening'; route: string; token: number }
  | { status: 'open'; route: string }
  | { status: 'not-found'; route: string; kind: 'project' | 'example'; problem?: OpenProblem }
  | { status: 'failed'; route: string }

export const useProjectOpen = create<ProjectOpenState>(() => ({ status: 'idle' }))

let latest = 0

/** The route name of a project that is only in memory until it has something in it. */
export const NEW_PROJECT = 'new'

// Opens and moves still running: an import waits for them, so it writes its file to the
// project the editor ends up showing
const underWay = new Set<Promise<unknown>>()
function track<T>(run: Promise<T>): Promise<T> {
  underWay.add(run)
  void run.finally(() => underWay.delete(run)).catch(() => undefined)
  return run
}

// Wait until no open or move is under way, or until `deadline`: an open that never finishes
// shouldn't hold an import forever.
async function settleBy(deadline: number): Promise<void> {
  while (underWay.size > 0) {
    const left = deadline - Date.now()
    if (left <= 0) return
    await Promise.race([
      Promise.allSettled([...underWay]),
      new Promise(resolve => setTimeout(resolve, left)),
    ])
  }
}

/** Resolves once no open or move is under way, or after `timeoutMs`. */
export function projectSettled(timeoutMs = 10_000): Promise<void> {
  return settleBy(Date.now() + timeoutMs)
}

// Imports writing into the project now: a move waits for them, since each has already read
// where to write
const inUse = new Set<Promise<void>>()

/**
 * Hold the project an import writes into, once no open or move is under way: a move that
 * starts meanwhile waits until `release` is called, so the import's files go with it.
 */
export async function holdProject(timeoutMs = 10_000): Promise<() => void> {
  const deadline = Date.now() + timeoutMs
  await settleBy(deadline)
  // A move may have started between the last check and this task: wait for it too
  while (underWay.size > 0 && Date.now() < deadline) await settleBy(deadline)
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  inUse.add(held)
  return () => {
    inUse.delete(held)
    release()
  }
}

export const routePath = (prefix: RoutePrefix, name: string | null) =>
  name ? `${prefix}/${name}` : ''

/** Where an opened document lives, for the file-system store. */
interface Location {
  directory: FileSystemDirectoryHandle | null
  name: string
  storage: StorageType
}

/**
 * Show a document. The timeline panel follows it through `bindTimeline`. `keysProject` names
 * the project for the per-project key choices in Settings.
 */
function showDoc(doc: EditorDoc, keysProject?: string) {
  // The project's own keys win over the browser's, so they go in before anything reads a key
  getKeysStore().setProjectKeys(doc.meta?.apiKeys as KeysConfig | undefined, keysProject)
  resetTimelinePanel()
  getUIStore().setStarterHintNodeId(null)
  docStore().load(doc)
  expandTimelineIfAnimated(doc)
}

function begin(route: string): number {
  latest += 1
  useProjectOpen.setState({ status: 'opening', route, token: latest }, true)
  return latest
}

const current = (token: number) => token === latest

/** Load a project file; open it if no later open started meanwhile. */
async function openJson(
  token: number,
  route: string,
  json: unknown,
  name: string,
  { keysProject, location }: { keysProject?: string; location?: Location } = {}
): Promise<boolean> {
  const { doc, warnings } = await loadDoc(json, name)
  if (!current(token)) return false
  for (const w of warnings) console.info('[open]', w)
  if (location) {
    const fs = useFileSystemStore.getState()
    fs.setCurrentDirectory(location.directory, location.name)
    fs.setActiveStorageType(location.storage)
  }
  showDoc(doc, keysProject)
  // Shown to the user, since saving writes the project as converted
  getUIStore().setLoadWarnings(warnings)
  useProjectOpen.setState({ status: 'open', route }, true)
  return true
}

function failed(token: number, route: string, message: string, error: unknown) {
  if (!current(token)) return
  useProjectOpen.setState({ status: 'failed', route }, true)
  useFileSystemStore.getState().setError({
    type: 'unknown',
    message,
    details: error instanceof Error ? error.message : String(error),
    originalError: error,
  })
}

/**
 * Open what the route names. Does nothing when the editor already has that route open or
 * opening, e.g. the route a save just moved the document to.
 */
export function openRoute(
  prefix: RoutePrefix,
  name: string | null,
  options: { onExampleOpened?: (name: string) => void } = {}
): Promise<void> {
  const route = routePath(prefix, name)
  const state = useProjectOpen.getState()
  if ((state.status === 'open' || state.status === 'opening') && state.route === route) {
    return Promise.resolve()
  }
  return track(open(prefix, name, route, begin(route), options))
}

async function open(
  prefix: RoutePrefix,
  name: string | null,
  route: string,
  token: number,
  { onExampleOpened }: { onExampleOpened?: (name: string) => void }
): Promise<void> {
  const notFound = (kind: 'project' | 'example', problem?: OpenProblem) => {
    if (current(token)) useProjectOpen.setState({ status: 'not-found', route, kind, problem }, true)
  }
  try {
    if (!name) {
      await openJson(token, route, newProjectJSON, 'Untitled')
      return
    }
    const keysProject = keysProjectId(prefix, name)
    const inMemory: Location = { directory: null, name, storage: 'memory' }
    if (name === NEW_PROJECT || prefix === '/examples') {
      const json = memoryProjectStore.getProjectJson(name)
      if (json) {
        await openJson(token, route, json, name, { keysProject, location: inMemory })
        return
      }
    }
    if (name === NEW_PROJECT) {
      await openJson(token, route, newProjectJSON, NEW_PROJECT, { keysProject, location: inMemory })
      return
    }
    if (prefix === '/examples') {
      const url = exampleProjectUrls[`../examples/${name}/noodles.json`]
      if (!url) {
        notFound('example')
        return
      }
      const response = await fetch(url)
      if (!response.ok) throw new Error(`Failed to fetch example: ${response.statusText}`)
      const json = await response.json()
      if (!current(token)) return
      await copyExampleAssetsToMemory(name, name)
      if (await openJson(token, route, json, name, { keysProject, location: inMemory })) {
        onExampleOpened?.(name)
      }
      return
    }
    let storage = useFileSystemStore.getState().activeStorageType
    let result = await load(storage, name)
    if (!current(token)) return
    // A project kept in this browser opens by its route too, e.g. after a reload, when the
    // storage type is back to the browser's default
    if (!result.success && result.error.type === 'not-found' && storage !== 'opfs') {
      const kept = await loadFromBrowser(name)
      if (!current(token)) return
      if (kept?.success) {
        storage = 'opfs'
        result = kept
      }
    }
    if (!result.success) {
      const { type, directoryHandle } = result.error
      analytics.track('project_open_failed', {
        storageType: storage,
        reason: openFailureReason(type),
        source: 'url',
      })
      if (type === 'not-found') {
        notFound('project', { reason: 'not-found' })
        return
      }
      if ((type === 'permission-prompt' || type === 'permission-denied') && directoryHandle) {
        // A remembered folder whose permission the browser reset, e.g. after a restart
        notFound('project', { reason: type, directoryHandle })
        return
      }
      throw new Error(result.error.message)
    }
    const location = { directory: result.data.directoryHandle, name, storage }
    if (await openJson(token, route, result.data.projectData, name, { keysProject, location })) {
      analytics.track('project_opened', { storageType: storage, source: 'url' })
    }
  } catch (error) {
    failed(token, route, 'Error opening project', error)
  }
}

/**
 * Open a project file the user picked, such as an import or one the not-found dialog found,
 * under `route`. It overtakes an open still under way.
 */
export function openFile(
  json: unknown,
  name: string,
  route: string,
  keysProject?: string
): Promise<void> {
  const token = begin(route)
  return track(
    (async () => {
      try {
        await openJson(token, route, json, name, { keysProject })
      } catch (error) {
        failed(token, route, 'Error opening project', error)
      }
    })()
  )
}

async function loadFromBrowser(name: string) {
  try {
    const root = await getOPFSRoot()
    await (await root.getDirectoryHandle(name)).getFileHandle('noodles.json')
  } catch {
    return null
  }
  return load('opfs', name)
}

/**
 * The open document was saved to a folder: it is now the project at `/projects/<name>`, and
 * navigating there keeps it as it is. Any open still under way is dropped.
 */
export function savedAs(
  directory: FileSystemDirectoryHandle,
  name: string,
  storage: StorageType = 'fileSystemAccess'
) {
  latest += 1
  const fs = useFileSystemStore.getState()
  fs.setCurrentDirectory(directory, name)
  fs.setActiveStorageType(storage)
  useProjectOpen.setState({ status: 'open', route: routePath('/projects', name) }, true)
}

// A name no project in this browser or in a remembered folder has (a remembered folder wins
// when a route names both), with its folder made. Tabs take turns, so two new projects never
// share a folder.
async function makeUnusedFolder(
  root: FileSystemDirectoryHandle
): Promise<{ name: string; directory: FileSystemDirectoryHandle }> {
  const make = async () => {
    const taken = new Set(await directoryHandleCache.getAllProjectNames().catch(() => []))
    for await (const entry of root.values()) taken.add(entry.name)
    for (let i = 1; ; i++) {
      const name = i === 1 ? 'untitled' : `untitled-${i}`
      if (!taken.has(name)) {
        return { name, directory: await root.getDirectoryHandle(name, { create: true }) }
      }
    }
  }
  const locks = (navigator as { locks?: LockManager }).locks
  return locks ? locks.request('noodles-new-project-folder', make) : make()
}

/**
 * Move the new project from memory to this browser's storage: its document and the files
 * imported into it get a folder of their own there. Returns the project's name, or null when it
 * stays in memory, as when the browser has no OPFS or refuses it (private windows can), or
 * when another open started meanwhile. It waits for imports holding the project, and an
 * import that starts meanwhile waits for it (`holdProject`).
 */
export function keepNewProjectInBrowser(json: NoodlesProjectJSON): Promise<string | null> {
  return track(
    (async () => {
      const fs = useFileSystemStore.getState()
      if (fs.activeStorageType !== 'memory' || fs.currentProjectName !== NEW_PROJECT) return null
      // Any open that starts from here on wins over the move
      const token = latest
      try {
        // Imports already writing into memory finish first, so their files are copied too
        await Promise.allSettled([...inUse])
        const root = await getOPFSRoot()
        const { name, directory } = await makeUnusedFolder(root)
        const copied = await copyMemoryDataToDirectory(NEW_PROJECT, directory)
        if (!copied.success) throw copied.error.originalError ?? new Error(copied.error.message)
        const saved = await save('opfs', name, { ...json, name } as NoodlesProjectJSON, new Map(), {
          skipGitCommit: true,
        })
        if (!saved.success) throw saved.error.originalError ?? new Error(saved.error.message)
        // Another project opened or started opening meanwhile: the copy stays, listed with the
        // others, and the editor goes on to that project
        if (!current(token) || useFileSystemStore.getState().currentProjectName !== NEW_PROJECT) {
          return null
        }
        savedAs(directory, name, 'opfs')
        memoryProjectStore.deleteProject(NEW_PROJECT)
        return name
      } catch (error) {
        console.warn('[project] keeping the new project in memory:', error)
        return null
      }
    })()
  )
}

/** The user closed the not-found dialog: the editor keeps what it had. */
export function dismissNotFound() {
  if (useProjectOpen.getState().status === 'not-found') {
    useProjectOpen.setState({ status: 'idle' }, true)
  }
}

/** The editor closed: drop any open under way, and open the route afresh next time. */
export function closeProject() {
  latest += 1
  useProjectOpen.setState({ status: 'idle' }, true)
}
