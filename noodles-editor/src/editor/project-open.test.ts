// Opening the project the route names: the latest open wins, a failed open changes nothing,
// and a not-found dialog goes away once another open starts. A new project moves to this
// browser's storage, and opens from there by its route.
import type { EditorDoc } from '@noodles.gl/planner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useFileSystemStore } from '../noodles/filesystem-store'
import { copyMemoryDataToDirectory, load, readAsset } from '../noodles/storage'
import { getOPFSRoot } from '../noodles/utils/filesystem'
import { memoryProjectStore } from '../noodles/utils/memory-project-store'
import type { NoodlesProjectJSON } from '../noodles/utils/serialization'
import { docStore } from './doc-store'
import {
  closeProject,
  holdProject,
  keepNewProjectInBrowser,
  NEW_PROJECT,
  openFile,
  openRoute,
  projectSettled,
  savedAs,
  useProjectOpen,
} from './project-open'

vi.mock('../noodles/storage', async importOriginal => {
  const storage = await importOriginal<typeof import('../noodles/storage')>()
  return {
    ...storage,
    load: vi.fn(),
    copyMemoryDataToDirectory: vi.fn(storage.copyMemoryDataToDirectory),
  }
})

type LoadResult = Awaited<ReturnType<typeof load>>

const folder = (name: string) => ({ name }) as FileSystemDirectoryHandle
const docNamed = (name: string): EditorDoc => ({ version: 1, name, nodes: [], edges: [] })
const found = (name: string, projectData: unknown = docNamed(name)): LoadResult =>
  ({ success: true, data: { directoryHandle: folder(name), projectData } }) as LoadResult

// A load that finishes when the test says so
function deferLoad() {
  let finish!: (result: LoadResult) => void
  vi.mocked(load).mockImplementationOnce(() => new Promise(resolve => (finish = resolve)))
  return (result: LoadResult) => finish(result)
}

// Let the opens' awaits run
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe('openRoute', () => {
  beforeEach(() => {
    useFileSystemStore.getState().reset()
    useFileSystemStore.getState().setActiveStorageType('fileSystemAccess')
  })
  afterEach(() => {
    closeProject()
    vi.mocked(load).mockReset()
  })

  it('opens the project the route shows when two opens finish out of order', async () => {
    const finishA = deferLoad()
    const finishB = deferLoad()
    const a = openRoute('/projects', 'a')
    const b = openRoute('/projects', 'b')
    finishB(found('b'))
    await b
    finishA(found('a'))
    await a
    expect(docStore().get().doc.name).toBe('b')
    expect(useFileSystemStore.getState().currentProjectName).toBe('b')
    expect(useFileSystemStore.getState().currentDirectory?.name).toBe('b')
    expect(useProjectOpen.getState()).toEqual({ status: 'open', route: '/projects/b' })
  })

  it('leaves the open project and its folder as they were when a file fails to load', async () => {
    vi.mocked(load).mockResolvedValueOnce(found('a'))
    await openRoute('/projects', 'a')
    docStore().edit(d => ({ ...d, name: 'a, edited' }))

    // Not a project file: converting it throws
    vi.mocked(load).mockResolvedValueOnce(found('broken', null))
    await openRoute('/projects', 'broken')

    expect(useProjectOpen.getState()).toEqual({ status: 'failed', route: '/projects/broken' })
    expect(docStore().get().doc.name).toBe('a, edited')
    expect(docStore().get().dirty).toBe(true)
    const fs = useFileSystemStore.getState()
    expect(fs.currentProjectName).toBe('a')
    expect(fs.currentDirectory?.name).toBe('a')
    expect(fs.activeStorageType).toBe('fileSystemAccess')
    expect(fs.error?.message).toBe('Error opening project')
  })

  it('drops not found once another open starts', async () => {
    vi.mocked(load).mockResolvedValueOnce({
      success: false,
      error: { type: 'not-found', message: 'missing' },
    } as LoadResult)
    await openRoute('/projects', 'missing')
    expect(useProjectOpen.getState()).toMatchObject({ status: 'not-found', kind: 'project' })

    const finish = deferLoad()
    const next = openRoute('/projects', 'a')
    expect(useProjectOpen.getState()).toMatchObject({ status: 'opening', route: '/projects/a' })
    finish(found('a'))
    await next
    expect(useProjectOpen.getState()).toEqual({ status: 'open', route: '/projects/a' })
  })

  it('keeps a document a save moved to the route, instead of reading it back', async () => {
    docStore().load(docNamed('example'))
    docStore().edit(d => ({ ...d, name: 'flights' }))
    const { loadId } = docStore().get()
    savedAs(folder('flights'), 'flights')
    await openRoute('/projects', 'flights')
    expect(load).not.toHaveBeenCalled()
    expect(docStore().get().loadId).toBe(loadId)
    expect(docStore().canUndo()).toBe(true)
    expect(useFileSystemStore.getState()).toMatchObject({
      currentProjectName: 'flights',
      activeStorageType: 'fileSystemAccess',
    })
  })

  it('a file the not-found dialog found overtakes the open under way, and the route keeps it', async () => {
    const finish = deferLoad()
    const fromRoute = openRoute('/projects', 'a')
    const picked = openFile({ ...docNamed('a'), meta: { from: 'picked' } }, 'a', '/projects/a')
    await picked
    // The route change that follows the dialog
    await openRoute('/projects', 'a')
    finish(found('a', { ...docNamed('a'), meta: { from: 'disk' } }))
    await fromRoute
    await settle()
    expect(docStore().get().doc.meta).toEqual({ from: 'picked' })
    expect(load).toHaveBeenCalledTimes(1)
    expect(useProjectOpen.getState()).toEqual({ status: 'open', route: '/projects/a' })
  })
})

describe('a new project', () => {
  // Folders this test made in the browser's storage
  const made: string[] = []
  const opfs = async () => {
    const root = await getOPFSRoot()
    const names: string[] = []
    for await (const entry of root.values()) names.push(entry.name)
    return { root, names }
  }

  beforeEach(() => {
    useFileSystemStore.getState().reset()
    memoryProjectStore.deleteProject(NEW_PROJECT)
  })
  afterEach(async () => {
    closeProject()
    vi.mocked(load).mockReset()
    const root = await getOPFSRoot()
    for (const name of made.splice(0)) await root.removeEntry(name, { recursive: true })
  })

  it('moves to this browser with its files once it has something in it', async () => {
    await openRoute('/projects', NEW_PROJECT)
    expect(useFileSystemStore.getState()).toMatchObject({
      currentProjectName: NEW_PROJECT,
      activeStorageType: 'memory',
    })
    memoryProjectStore.writeAsset(NEW_PROJECT, 'places.geojson', '{"type":"FeatureCollection"}')
    const before = (await opfs()).names

    const name = await keepNewProjectInBrowser(docNamed('edited') as unknown as NoodlesProjectJSON)
    if (!name) throw new Error('expected the project to move')
    made.push(name)

    // A name no project in this browser had
    expect(name).toMatch(/^untitled(-\d+)?$/)
    expect(before).not.toContain(name)
    const file = await readAsset('opfs', name, 'places.geojson')
    expect(file.success && file.data).toBe('{"type":"FeatureCollection"}')
    const dir = await (await opfs()).root.getDirectoryHandle(name)
    const json = JSON.parse(
      await (await (await dir.getFileHandle('noodles.json')).getFile()).text()
    )
    expect(json.name).toBe(name)
    expect(useFileSystemStore.getState()).toMatchObject({
      currentProjectName: name,
      activeStorageType: 'opfs',
    })
    expect(useProjectOpen.getState()).toEqual({ status: 'open', route: `/projects/${name}` })
    // The next new project starts empty
    expect(memoryProjectStore.has(NEW_PROJECT)).toBe(false)
  })

  it('takes the files of an import already writing when it moves', async () => {
    await openRoute('/projects', NEW_PROJECT)
    const release = await holdProject()
    vi.mocked(copyMemoryDataToDirectory).mockClear()
    const moving = keepNewProjectInBrowser(docNamed('x') as unknown as NoodlesProjectJSON)
    // The import read where to write before the move began, and writes a while after: the
    // move copies nothing until it is done
    vi.useRealTimers()
    try {
      await new Promise(resolve => setTimeout(resolve, 200))
    } finally {
      vi.useFakeTimers()
    }
    expect(copyMemoryDataToDirectory).not.toHaveBeenCalled()
    memoryProjectStore.writeAsset(NEW_PROJECT, 'late.csv', 'a,b')
    release()
    const name = await moving
    if (!name) throw new Error('expected the project to move')
    made.push(name)
    const file = await readAsset('opfs', name, 'late.csv')
    expect(file.success && file.data).toBe('a,b')
  })

  it('gives way to a project that starts opening while it moves', async () => {
    await openRoute('/projects', NEW_PROJECT)
    const moving = keepNewProjectInBrowser(docNamed('x') as unknown as NoodlesProjectJSON)
    const finish = deferLoad()
    const opening = openRoute('/projects', 'flights')
    const name = await moving
    if (name) made.push(name)
    // The browser copy is left where it is; the editor goes on to the other project
    else made.push(...(await opfs()).names.filter(n => /^untitled(-\d+)?$/.test(n)))
    expect(name).toBe(null)
    finish(found('flights'))
    await opening
    expect(useProjectOpen.getState()).toEqual({ status: 'open', route: '/projects/flights' })
    expect(useFileSystemStore.getState().currentProjectName).toBe('flights')
  })

  it('never gives two moves at once the same folder', async () => {
    await openRoute('/projects', NEW_PROJECT)
    const before = new Set((await opfs()).names)
    const json = docNamed('x') as unknown as NoodlesProjectJSON
    const moved = await Promise.all([keepNewProjectInBrowser(json), keepNewProjectInBrowser(json)])
    const created = (await opfs()).names.filter(n => !before.has(n))
    made.push(...created)
    expect(created).toHaveLength(2)
    // One of them is the project the editor shows now
    expect(moved.filter(Boolean)).toHaveLength(1)
  })

  it('stays where it is when it is not the new project in memory', async () => {
    vi.mocked(load).mockResolvedValueOnce(found('flights'))
    await openRoute('/projects', 'flights')
    expect(await keepNewProjectInBrowser(docNamed('x') as unknown as NoodlesProjectJSON)).toBe(null)
    expect(useFileSystemStore.getState().currentProjectName).toBe('flights')
  })

  it('opens from this browser by its route when no folder is remembered for it', async () => {
    const root = await getOPFSRoot()
    const dir = await root.getDirectoryHandle('kept-in-browser', { create: true })
    made.push('kept-in-browser')
    const writable = await (
      await dir.getFileHandle('noodles.json', { create: true })
    ).createWritable()
    await writable.write(JSON.stringify(docNamed('kept-in-browser')))
    await writable.close()
    useFileSystemStore.getState().setActiveStorageType('fileSystemAccess')
    vi.mocked(load)
      .mockResolvedValueOnce({
        success: false,
        error: { type: 'not-found', message: 'No cached directory handle' },
      })
      .mockResolvedValueOnce(found('kept-in-browser'))

    await openRoute('/projects', 'kept-in-browser')

    expect(vi.mocked(load).mock.calls.map(([type]) => type)).toEqual(['fileSystemAccess', 'opfs'])
    expect(useFileSystemStore.getState()).toMatchObject({
      currentProjectName: 'kept-in-browser',
      activeStorageType: 'opfs',
    })
  })

  it('settles once the open under way has finished', async () => {
    const finish = deferLoad()
    const opening = openRoute('/projects', 'a')
    let settled = false
    const waiting = projectSettled().then(() => (settled = true))
    await settle()
    expect(settled).toBe(false)
    finish(found('a'))
    await opening
    await waiting
    expect(useFileSystemStore.getState().currentProjectName).toBe('a')
  })
})
