import type { EditorDoc } from '@noodles.gl/planner'
import { describe, expect, it } from 'vitest'
import { composeReply, followUps, STEP_LIMIT_NOTE, summarizeChanges } from './reply-summary'
import type { ToolCall } from './types'

const doc = (nodes: EditorDoc['nodes'], edges: EditorDoc['edges'] = []): EditorDoc => ({
  version: 1,
  name: 'p',
  nodes,
  edges,
})

const before = doc([
  { id: 'n1', op: 'file', name: 'trips', x: 0, y: 0, params: {} },
  { id: 'n9', op: 'deck', name: 'deck', x: 900, y: 0, params: {} },
])

// The nyc-taxis run: an attribute and a hexagon layer, wired into the deck
const heatmap = doc(
  [
    ...before.nodes,
    { id: 'n2', op: 'attribute', name: 'pickup', x: 300, y: 0, params: { name: 'pickup' } },
    { id: 'n3', op: 'hexagon', name: 'pickups', x: 600, y: 0, params: { position: 'pickup' } },
  ],
  [
    { id: 'e1', source: 'n1', sourcePort: 'out', target: 'n2', targetPort: 'in' },
    { id: 'e2', source: 'n2', sourcePort: 'out', target: 'n3', targetPort: 'in' },
    { id: 'e3', source: 'n3', sourcePort: 'out', target: 'n9', targetPort: 'layers' },
  ]
)

const failedEdit: ToolCall = {
  name: 'apply_modifications',
  params: {},
  result: {
    success: false,
    error:
      'Nothing was applied. Fix these and send the whole batch again:\nmodifications[1] (delete_edge): No such wire\nmodifications[2] (delete_edge): No such wire',
  },
}
const goodEdit: ToolCall = { name: 'apply_modifications', params: {}, result: { success: true } }

const reply = (over: Partial<Parameters<typeof composeReply>[0]>) =>
  composeReply({
    text: '',
    aborted: false,
    hitStepLimit: false,
    toolCalls: [],
    before,
    after: before,
    ...over,
  })

describe('composeReply', () => {
  it("keeps the model's own reply", () => {
    expect(reply({ text: 'Done: a hexagon layer.', after: heatmap })).toBe('Done: a hexagon layer.')
  })

  it('says what changed and what to try next when the model wrote nothing', () => {
    const text = reply({ after: heatmap, toolCalls: [failedEdit, goodEdit] })
    expect(text).toMatch(/^I added attribute `pickup` and hexagon layer `pickups`\./)
    expect(text).toContain('Next you could:')
    expect(text).toContain('- Show `pickups` in 3D')
    expect(text).not.toContain('(stopped)')
    // A failed batch the model fixed is not the user's concern
    expect(text).not.toContain('No such wire')
  })

  it('notes a run that ran out of steps, with or without its own words', () => {
    expect(reply({ after: heatmap, hitStepLimit: true })).toContain(STEP_LIMIT_NOTE)
    expect(reply({ text: 'Added it.', after: heatmap, hitStepLimit: true })).toBe(
      `Added it.\n\n${STEP_LIMIT_NOTE}`
    )
  })

  it('notes the step limit when the model wrote only an opening line', () => {
    expect(reply({ text: "I'll look at the graph.", hitStepLimit: true })).toBe(
      `I'll look at the graph.\n\n${STEP_LIMIT_NOTE}`
    )
  })

  it('counts a rename, a move or a bypass as an update', () => {
    const renamed = doc([{ ...before.nodes[0], name: 'rides' }, before.nodes[1]])
    expect(reply({ after: renamed })).toBe('I updated `rides`.')
    const moved = doc([{ ...before.nodes[0], x: 200 }, before.nodes[1]])
    expect(reply({ after: moved })).toBe('I updated `trips`.')
    const bypassed = doc([{ ...before.nodes[0], flags: { bypass: true } }, before.nodes[1]])
    expect(reply({ after: bypassed })).toBe('I updated `trips`.')
  })

  it('mentions saved files, apart from a graph edit that failed', () => {
    const wrote: ToolCall = {
      name: 'write_file',
      params: {},
      result: { success: true, data: { path: '@/.agent/pickups.csv' } },
    }
    expect(reply({ toolCalls: [wrote, failedEdit] })).toBe(
      'I saved `@/.agent/pickups.csv`.\n\nThe graph edit failed, so the graph is unchanged: modifications[1] (delete_edge): No such wire; modifications[2] (delete_edge): No such wire'
    )
  })

  it('says when a last edit failed after earlier ones landed', () => {
    expect(reply({ after: heatmap, toolCalls: [goodEdit, failedEdit] })).toContain(
      'My last edit failed and was not applied: modifications[1]'
    )
  })

  it('says nothing was applied when the last edit failed', () => {
    expect(reply({ toolCalls: [goodEdit, failedEdit] })).toBe(
      'I tried to change the graph, but the edit failed, so the project is unchanged: modifications[1] (delete_edge): No such wire; modifications[2] (delete_edge): No such wire'
    )
  })

  it('shows (stopped) only when the user stopped the run', () => {
    expect(reply({ aborted: true })).toBe('(stopped)')
    expect(reply({ aborted: true, after: heatmap })).toMatch(/^Stopped\. So far I added/)
    expect(reply({})).toBe(
      'I could not finish an answer. Try asking again, or rephrase the request.'
    )
    expect(reply({ hitStepLimit: true })).toMatch(/^I ran out of steps/)
  })
})

describe('summarizeChanges', () => {
  it('names updates, deletions, wires and keyframes', () => {
    const after = doc(
      [{ id: 'n1', op: 'file', name: 'trips', x: 0, y: 0, params: { url: '@/b.csv' } }],
      [{ id: 'e1', source: 'n1', sourcePort: 'out', target: 'n1', targetPort: 'par:x' }]
    )
    after.timeline = { length: 10, fps: 30, tracks: [] }
    expect(summarizeChanges(before, after)).toBe(
      'updated `trips`, deleted `deck`, connected 1 wire and changed keyframes'
    )
    expect(summarizeChanges(before, before)).toBeNull()
  })
})

describe('followUps', () => {
  it('suggests only parameters the layer has, at most three', () => {
    const ideas = followUps(before, heatmap)
    expect(ideas).toEqual([
      'Show `pickups` in 3D',
      'Try a different color range on `pickups`',
      'Change the radius of `pickups`',
    ])
  })

  it('suggests nothing when no layer changed', () => {
    const after = doc([{ ...before.nodes[0], params: { url: '@/b.csv' } }, before.nodes[1]])
    expect(followUps(before, after)).toEqual([])
  })
})
