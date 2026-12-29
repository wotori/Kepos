import test from 'node:test'
import assert from 'node:assert/strict'
import { ownerApi, type GraphData } from '../src/api/owner'
import { layout, ancestry, byTopic, project, hostTopology } from '../src/state/graph'
import { topology } from '../../tree/topology'
import { visualizers } from '../../tree/visualizers'

function turn(id: string, branch = 'root') {
  return { id, branch, question: id, preview: '', notes: 0 }
}
function fork(id: string, at: string) {
  return { id, at, title: id, quote: 'цитата', side: 'answer' as const }
}

function interleaved(): GraphData {
  return {
    title: 'test',
    turns: [turn('one'), turn('a', 'A'), turn('two'), turn('b', 'B'), turn('next', 'A'), turn('three')],
    branches: [fork('A', 'one'), fork('B', 'a'), fork('C', 'one'), fork('D', 'two')],
  }
}

const treeShape: NonNullable<GraphData['treeShape']> = {
  version: 1,
  nodes: [
    [0, null, 0, 0],
    [1, 0, 1, 2],
    [0, 0, 1, 0],
    [2, 1, 2, 3],
    [1, 1, 2, 2],
    [0, 2, 2, 0],
    [3, 0, 1, 4],
    [4, 2, 2, 1],
  ],
}

test('map keeps forks at the original question even after later continuations', () => {
  const { nodes, last } = layout(interleaved())
  assert.deepEqual([...ancestry(nodes, 'b')], ['b', 'a', 'one'])
  assert.deepEqual([...ancestry(nodes, 'next')], ['next', 'a', 'one'])
  assert.deepEqual([...ancestry(nodes, 'three')], ['three', 'two', 'one'])
  assert.equal(nodes.get('three')?.lane, 0)
  assert.equal(nodes.get('a')?.lane, nodes.get('next')?.lane)
  assert.equal(nodes.get('a')?.depth, 1)
  assert.equal(nodes.get('empty:C')?.empty, true)
  assert.equal(nodes.get('empty:D')?.parent, 'two')
  assert.equal(new Set([...last.values()].map((id) => nodes.get(id)?.lane)).size, 5)
})

test('the local host shape preserves map order, fork targets, and current thoughts', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...interleaved(), treeShape }))
  const graph = await ownerApi('test').call('/graph', { id: 'one', withThoughts: true })
  assert.deepEqual(graph.treeShape, treeShape)
  const remote = await ownerApi('test', true).call('/graph', { id: 'one' })
  assert.equal(remote.treeShape, undefined)
  graph.turns[1].ideas = [{ text: 'Тезис', quote: 'а', start: 0, kind: 'model', side: 'answer' }]
  const shape = hostTopology(graph)
  assert.ok(shape)
  const expected = topology(graph)
  assert.deepEqual([...shape.nodes], [...expected.nodes])
  assert.deepEqual([...shape.last], [...expected.last])
  assert.deepEqual(layout(graph), layout({ ...graph, treeShape: undefined }))
  assert.equal(shape.nodes.get('a')?.ideaCount, 1)
  assert.equal(shape.last.get('D'), 'empty:D')
  assert.equal(layout(graph).nodes.get('b')?.fork, graph.branches[1])
})

test('remote hosts must negotiate tree coordinates and can revoke them on refresh', async (t) => {
  let version = 1
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      ...interleaved(),
      treeShape,
      remoteCore: { version, engine: 'rust', treeShape: 1 },
    }),
  )
  const api = ownerApi('test', true)
  await api.call('/catalog')
  assert.deepEqual((await api.call('/graph', { id: 'one' })).treeShape, treeShape)
  version = 2
  await api.call('/catalog')
  assert.equal((await api.call('/graph', { id: 'one' })).treeShape, undefined)
})

test('bad shape metadata never redirects a turn, an ancestor or an empty branch', () => {
  const graph = interleaved()
  const expected = layout(graph)
  const { nodes } = treeShape
  const replace = (index: number, row: unknown) => ({
    version: 1,
    nodes: nodes.map((entry, i) => (index === i ? row : entry)),
  })
  for (const invalid of [
    undefined,
    null,
    { ...treeShape, version: 2 },
    { version: 1, nodes: {} },
    { version: 1, nodes: nodes.slice(0, -1) },
    { version: 1, nodes: [...nodes, nodes[6]] },
    { version: 1, nodes: [...nodes.slice(0, 6), nodes[7], nodes[6]] },
    replace(0, [0, 0, 0, 0]),
    replace(1, null),
    replace(1, {}),
    replace(1, [1, 0, 1]),
    replace(1, [1, 0, 1, 2, 'other']),
    replace(1, [2, 0, 1, 2]),
    replace(1, [1, 1, 1, 2]),
    replace(1, [1, null, 1, 2]),
    replace(1, [1, '0', 1, 2]),
    replace(1, [1, 0, 8, 2]),
    replace(1, [1, 0, 1, 1.5]),
    replace(1, [1, 0, 1, 5]),
    replace(1, [1, 0, 1, 0]),
    replace(4, [1, 1, 2, 4]),
    replace(7, [4, 2, 2, 4]),
  ]) {
    const data = { ...graph, treeShape: invalid } as GraphData
    assert.equal(hostTopology(data), undefined)
    assert.deepEqual(layout(data), expected)
  }
})

test('stale coordinates are ignored when the branch anchor or conversation changes', () => {
  const graph = interleaved()
  graph.branches[1].at = 'two'
  assert.equal(hostTopology({ ...graph, treeShape }), undefined)
  assert.equal(layout({ ...graph, treeShape }).nodes.get('b')?.parent, 'two')
  const extended = interleaved()
  extended.turns.push(turn('new', 'D'))
  assert.equal(hostTopology({ ...extended, treeShape }), undefined)
  assert.deepEqual(layout({ ...extended, treeShape }), layout(extended))
})

test('execution stays on the exact step in every view, outside the layout plugin input', () => {
  const execution = { mode: 'agent', outcome: 'completed', operation: 'create', check: 'passed' } as const
  const graph = {
    title: 'test',
    turns: [turn('old'), { ...turn('file', 'A'), execution, insights: 1 }, turn('next')],
    branches: [fork('A', 'old')],
  }
  const { nodes } = layout(graph)
  const topics = byTopic(graph, nodes, [{ title: 'Project', turns: ['next', 'file'] }])
  for (const view of [nodes, topics.nodes]) {
    assert.equal(view.size, 3)
    assert.equal(view.get('old')?.execution, undefined)
    assert.equal(view.get('next')?.execution, undefined)
    for (const { grow } of visualizers) {
      const tree = project(view, (input) => {
        assert.ok(!('execution' in input.get('file')!))
        return grow(input)
      })
      assert.deepEqual(tree.get('file')?.step.execution, execution)
      assert.equal(tree.get('file')?.step.insights, 1)
    }
  }
})

test('map traverses long single conversations without recursive calls', () => {
  const { nodes } = layout({
    title: 'test',
    turns: Array.from({ length: 12000 }, (_, i) => turn(String(i))),
    branches: [],
  })
  assert.equal(nodes.get('11999')?.depth, 11999)
  assert.equal(ancestry(nodes, '11999').size, 12000)
})
