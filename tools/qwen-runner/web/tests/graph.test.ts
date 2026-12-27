import test from 'node:test'
import assert from 'node:assert/strict'
import { layout, ancestry } from '../src/state/graph'

function turn(id: string, branch = 'root') {
  return { id, branch, question: id, preview: '', notes: 0 }
}
function fork(id: string, at: string) {
  return { id, at, title: id, quote: 'цитата', side: 'answer' as const }
}

test('map keeps forks at the original question even after later continuations', () => {
  const { nodes, last } = layout({
    title: 'test',
    turns: [turn('one'), turn('a', 'A'), turn('two'), turn('b', 'B'), turn('next', 'A'), turn('three')],
    branches: [fork('A', 'one'), fork('B', 'a'), fork('C', 'one'), fork('D', 'two')],
  })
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
test('map traverses long single conversations without recursive calls', () => {
  const { nodes } = layout({
    title: 'test',
    turns: Array.from({ length: 12000 }, (_, i) => turn(String(i))),
    branches: [],
  })
  assert.equal(nodes.get('11999')?.depth, 11999)
  assert.equal(ancestry(nodes, '11999').size, 12000)
})
