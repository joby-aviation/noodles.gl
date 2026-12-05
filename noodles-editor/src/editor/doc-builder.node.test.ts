import type { EditorDoc } from '@noodles.gl/planner'
import { describe, expect, it } from 'vitest'
import { besideNetwork, commitBuilt } from './doc-builder'
import { drawingDoc, pointDoc } from './tool-docs'

const square: GeoJSON.Feature = {
  type: 'Feature',
  properties: {},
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
}

// A document with a deck alone at the origin, as a new project opens
const withDeck = (): EditorDoc => ({
  version: 1,
  name: 'tools',
  nodes: [{ id: 'deck', op: 'deck', name: 'deck', x: 0, y: 0, params: {} }],
  edges: [],
})

/** Commit what a tool built from the document's current state, as the tools do. */
function commit(doc: EditorDoc, build: (doc: EditorDoc) => ReturnType<typeof pointDoc>) {
  const before = new Set(doc.nodes.map(n => n.id))
  commitBuilt({ get: () => ({ doc }), edit: fn => fn(doc), set: () => {} }, build(doc))
  return doc.nodes.filter(n => !before.has(n.id))
}

const draw = (doc: EditorDoc) =>
  drawingDoc({ doc, basePosition: besideNetwork(doc, undefined) }, [square])

describe('commitBuilt placement', () => {
  it("draws into the project's deck from the left, though the tool started right of it", () => {
    const doc = withDeck()
    const added = commit(doc, draw)
    expect(Math.max(...added.map(n => n.x))).toBe(-350)
    expect(doc.nodes.find(n => n.id === 'deck')).toMatchObject({ x: 0, y: 0 })
  })

  it('stacks a second drawing below the first', () => {
    const doc = withDeck()
    const first = commit(doc, draw)
    const second = commit(doc, draw)
    expect(second.map(n => n.x)).toEqual(first.map(n => n.x))
    expect(Math.min(...second.map(n => n.y))).toBeGreaterThan(
      Math.max(...first.map(n => n.y)) + 180
    )
  })

  it('keeps a node that draws nothing left of the deck too', () => {
    const doc = withDeck()
    const [point] = commit(doc, d =>
      pointDoc({ doc: d, basePosition: besideNetwork(d, undefined) }, 1, 2)
    )
    expect(point).toMatchObject({ op: 'point', x: -350, y: 0 })
  })

  it("leaves a subnet's nodes where the tool put them, away from the root's deck", () => {
    const doc = withDeck()
    doc.nodes.push({ id: 'sub', op: 'subnet', name: 'sub', x: -600, y: 0, params: {} })
    const [point] = commit(doc, d =>
      pointDoc({ doc: d, network: 'sub', basePosition: besideNetwork(d, 'sub') }, 1, 2)
    )
    expect(point).toMatchObject({ parent: 'sub', x: 0, y: 0 })
  })

  it('puts a new deck a column right of the layers it draws', () => {
    const doc: EditorDoc = { version: 1, name: 'tools', nodes: [], edges: [] }
    const added = commit(doc, draw)
    const deck = added.find(n => n.op === 'deck')
    const layers = added.filter(n => n.op !== 'deck')
    expect(deck?.x).toBe(Math.max(...layers.map(n => n.x)) + 350)
  })
})
