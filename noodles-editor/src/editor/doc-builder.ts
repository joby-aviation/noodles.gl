// What a tool adds to a document, built as plain nodes and edges: Import Data, Draw, Measure,
// Point and the GIS wizard all lay out nodes beside each other, wire them, and draw what they
// make in the document's deck (or a new one). Pure, so a tool's output is tested directly; the
// caller commits it in one edit.

import type { DocEdge, DocNode, EditorDoc, ParamValue } from '@noodles.gl/planner'
import { newId, uniqueName } from './doc-ops'

export interface Built {
  nodes: DocNode[]
  edges: DocEdge[]
  /** The node to select and frame: the one holding what the user asked for. */
  primaryNodeId: string
  /** The deck its layers draw in, when it draws any. */
  deckId?: string
}

/** How features are drawn when a tool draws them: fill, outline and point colors, 0–255. */
export interface FeatureStyle {
  fill: number[]
  line: number[]
  /** Outline and line width, in pixels. */
  width?: number
  /** Point radius, in pixels. */
  radius?: number
}

export const SHAPE_STYLE: FeatureStyle = { fill: [59, 130, 246], line: [30, 64, 175] }

export class DocBuilder {
  readonly nodes: DocNode[] = []
  readonly edges: DocEdge[] = []
  private deckRef?: { id: string; isNew: boolean }
  private layerIndex?: number

  constructor(
    private readonly doc: EditorDoc,
    private readonly base: { x: number; y: number },
    private readonly parent?: string
  ) {}

  /** A node beside the base position, with a name unused in its network. */
  add(
    op: string,
    name: string,
    dx: number,
    dy: number,
    params: Record<string, ParamValue>
  ): string {
    const node: DocNode = {
      id: newId('n'),
      op,
      name: uniqueName(
        { ...this.doc, nodes: [...this.doc.nodes, ...this.nodes] },
        this.parent,
        name
      ),
      ...(this.parent ? { parent: this.parent } : {}),
      x: this.base.x + dx,
      y: this.base.y + dy,
      params,
    }
    this.nodes.push(node)
    return node.id
  }

  wire(
    source: string,
    sourcePort: string,
    target: string,
    targetPort: string,
    index?: number
  ): void {
    this.edges.push({
      id: newId('e'),
      source,
      sourcePort,
      target,
      targetPort,
      ...(index !== undefined ? { index } : {}),
    })
  }

  /** The document's deck, or a new one beside the base position. */
  deck(params: Record<string, ParamValue> = {}): { id: string; isNew: boolean } {
    if (this.deckRef) return this.deckRef
    const existing = this.doc.nodes.find(n => n.op === 'deck')
    this.deckRef = existing
      ? { id: existing.id, isNew: false }
      : { id: this.add('deck', 'deck', 950, 160, params), isNew: true }
    return this.deckRef
  }

  /** Draw a layer in the deck, after the layers it draws already. */
  draw(layer: string): void {
    const deck = this.deck()
    this.layerIndex ??=
      Math.max(
        -1,
        ...this.doc.edges
          .filter(e => e.target === deck.id && e.targetPort === 'layers')
          .map(e => e.index ?? 0)
      ) + 1
    this.wire(layer, 'out', deck.id, 'layers', this.layerIndex++)
  }

  /**
   * Draw a table of features (a `geom` column) as GeoJSON is drawn: a geojson node making its
   * vertex rows, then a fill, a path for lines, and points. Returns the geojson node.
   */
  drawFeatures(features: { id: string; port: string }, dx: number, style = SHAPE_STYLE): string {
    const width = style.width ?? 2
    const geo = this.add('geojson', 'shapes', dx, 0, {})
    this.wire(features.id, features.port, geo, 'in')
    const vertex = { position: '[lng, lat]', pathId: 'id', order: 'vertex' }
    const fill = this.add('polygon', 'fill', dx + 300, -160, {
      ...vertex,
      ringId: 'ring',
      fillColor: style.fill,
      stroked: true,
      lineColor: style.line,
      lineWidthScale: width,
      lineWidthUnits: 'pixels',
    })
    const lines = this.add('path', 'lines', dx + 300, 0, {
      ...vertex,
      lineColor: style.line,
      widthScale: width,
      widthUnits: 'pixels',
    })
    const points = this.add('scatter', 'points', dx + 300, 160, {
      position: '[lng, lat]',
      fillColor: style.fill,
      radiusScale: style.radius ?? 5,
      radiusUnits: 'pixels',
    })
    this.wire(geo, 'polygons', fill, 'in')
    this.wire(geo, 'lines', lines, 'in')
    this.wire(geo, 'points', points, 'in')
    for (const layer of [fill, lines, points]) this.draw(layer)
    return geo
  }

  built(primaryNodeId: string): Built {
    return { nodes: this.nodes, edges: this.edges, primaryNodeId, deckId: this.deckRef?.id }
  }
}

/** The size a node is drawn at, when the page knows it. */
export type NodeSize = (id: string) => { w: number; h: number } | undefined

// What a node takes when its drawn size is unknown, as a tool's new nodes always are: about the
// widest and tallest of the nodes a tool adds (a source with its ports, a deck)
const NODE_W = 220
const NODE_H = 180
// From the last column of new nodes to the deck they draw in, left edge to left edge
const DECK_PITCH = 350
// Between nodes stacked one below another
const ROW_GAP = 80

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * Moves the nodes a tool built so they read left to right into the deck they draw in. A new
 * deck goes a column right of the rightmost new node. With the document's own deck, the new
 * nodes stay where they were put if they end left of it and clear of the nodes already there;
 * otherwise their last column goes a column left of the deck, level with it or below the first
 * nodes in the way. Existing nodes never move. `size` gives the drawn size of existing nodes.
 */
export function placeBeforeDeck(
  doc: EditorDoc,
  nodes: DocNode[],
  deckId: string,
  size: NodeSize = () => undefined
): void {
  const newDeck = nodes.find(n => n.id === deckId)
  const others = nodes.filter(n => n !== newDeck)
  if (others.length === 0) return
  const right = Math.max(...others.map(n => n.x))
  if (newDeck) {
    newDeck.x = right + DECK_PITCH
    return
  }
  const deck = doc.nodes.find(n => n.id === deckId)
  if (!deck || deck.parent !== others[0].parent) return

  const here = doc.nodes.filter(n => n.parent === deck.parent)
  const rect = (n: DocNode): Rect => {
    const s = size(n.id)
    return { x: n.x, y: n.y, w: s?.w ?? NODE_W, h: s?.h ?? NODE_H }
  }
  const taken = here.map(rect)
  const left = Math.min(...others.map(n => n.x))
  const top = Math.min(...others.map(n => n.y))
  const bottom = Math.max(...others.map(n => n.y + NODE_H))
  const width = right + NODE_W - left
  // The new nodes' bounds with them at x, y, and half a gap around
  const m = ROW_GAP / 2
  const at = (x: number, y: number): Rect => ({
    x: x - m,
    y: y - m,
    w: width + 2 * m,
    h: bottom - top + 2 * m,
  })
  const inTheWay = (box: Rect) => taken.filter(t => overlaps(box, t))

  // Where the tool put them, when that already reads into the deck
  if (right + DECK_PITCH <= deck.x && inTheWay(at(left, top)).length === 0) return

  // Else a column left of the deck, moved down past whatever is in the way
  const x = deck.x - DECK_PITCH - (right - left)
  let y = deck.y
  for (let hit = inTheWay(at(x, y)); hit.length; hit = inTheWay(at(x, y))) {
    y = Math.max(...hit.map(t => t.y + t.h)) + ROW_GAP
  }
  for (const n of others) {
    n.x += x - left
    n.y += y - top
  }
}

/** Where a tool starts its nodes: right of the network's nodes, level with the top ones. */
export function besideNetwork(doc: EditorDoc, network?: string): { x: number; y: number } {
  const here = doc.nodes.filter(n => n.parent === network)
  if (here.length === 0) return { x: 0, y: 0 }
  return { x: Math.max(...here.map(n => n.x)) + 400, y: Math.min(...here.map(n => n.y)) }
}

/**
 * Where a tool's nodes go once built: left of the deck they draw in, or of their network's deck
 * when they draw nothing, so the deck stays the rightmost node (see placeBeforeDeck).
 */
export function placeBuilt(doc: EditorDoc, built: Built, size?: NodeSize): void {
  const parent = built.nodes[0]?.parent
  const deckId = built.deckId ?? doc.nodes.find(n => n.op === 'deck' && n.parent === parent)?.id
  if (deckId) placeBeforeDeck(doc, built.nodes, deckId, size)
}

/** Add what a tool built to the store's document in one edit, and select its main node. */
export function commitBuilt(
  store: {
    get(): { doc: EditorDoc }
    edit(fn: (doc: EditorDoc) => void, tag?: string): void
    set(patch: { selection: string[] }): void
  },
  built: Built
): void {
  placeBuilt(store.get().doc, built)
  store.edit(d => {
    d.nodes.push(...built.nodes)
    d.edges.push(...built.edges)
  })
  store.set({ selection: [built.primaryNodeId] })
}
