import test from 'node:test'
import assert from 'node:assert/strict'
import type { Graph, NodeDefinition } from '../src/api/studio'
import { connect, newNode, readGraph, withoutNode } from '../src/owner/studio/graph'

const catalog: NodeDefinition[] = [
  {
    kind: 'chat.reply',
    on: 'owner.message',
    params: ['prompt'],
    outcomes: ['delivered'],
    capability: 'model',
    model: true,
  },
  { kind: 'end', on: 'owner.message', params: [], outcomes: [], capability: '', model: false },
]
const graph: Graph = {
  id: 'example',
  format: 'kepos.graph/1',
  revision: 4,
  on: 'owner.message',
  entry: 'answer',
  budget: { steps: 2, modelCalls: 1 },
  nodes: [
    { id: 'answer', kind: 'chat.reply', prompt: 'assistant.v1', next: { delivered: 'end' } },
    { id: 'end', kind: 'end' },
  ],
}
test('graph import is declarative, catalog-bound, and refuses extra fields or ambiguous nodes', () => {
  const parse = (data: unknown) => readGraph(JSON.stringify(data), catalog)
  assert.deepEqual(parse(graph), graph)
  assert.throws(() => parse({ ...graph, token: 'hidden' }))
  assert.throws(() => parse({ ...graph, on: 'npc.turn' }))
  for (const change of [
    { kind: 'script' },
    { next: { exec: 'end' } },
    { prompt: {} },
    { id: 'end' },
    { id: '<html>' },
    { secret: 'test' },
  ]) {
    assert.throws(() => parse({ ...graph, nodes: [{ ...graph.nodes[0], ...change }, graph.nodes[1]] }))
  }
})
test('redirecting and removing nodes keeps the original revision intact', () => {
  const copy = newNode(catalog[1], graph.nodes)
  const draft = connect({ ...graph, nodes: [...graph.nodes, copy] }, 'answer', 'delivered', copy.id)
  assert.equal(draft.nodes[0].next?.delivered, copy.id)
  assert.equal(graph.nodes[0].next?.delivered, 'end')
  assert.equal(withoutNode(draft, copy.id).nodes[0].next?.delivered, undefined)
  assert.equal(withoutNode(draft, 'answer').entry, 'end')
  assert.notEqual(newNode(catalog[1], draft.nodes).id, copy.id)
})
