import test from 'node:test'
import assert from 'node:assert/strict'
import { layout } from '../src/state/graph'
import { growTree } from '../src/state/growth'

function turn(id: string, branch = 'root') {
  return { id, branch, question: id, preview: '', notes: 0 }
}
function fork(id: string, at: string) {
  return { id, at, title: id, quote: 'цитата', side: 'answer' as const }
}
test('every fork grows from the original leaf and an empty branch remains reachable', () => {
  const { nodes } = layout({
    title: 'test',
    turns: [
      turn('one'),
      turn('two'),
      turn('side', 'A'),
      turn('three'),
      turn('inner', 'B'),
      turn('more', 'A'),
    ],
    branches: [fork('A', 'one'), fork('B', 'side'), fork('C', 'two')],
  })
  const tree = growTree(nodes)
  assert.equal(tree.size, 7)
  for (const [from, to] of [
    ['one', 'two'],
    ['one', 'side'],
    ['side', 'inner'],
    ['side', 'more'],
    ['two', 'empty:C'],
  ]) {
    assert.deepEqual(tree.get(to)?.stem[0], tree.get(from)?.leaf)
  }
  assert.equal(tree.get('empty:C')?.step.empty, true)
  assert.deepEqual(growTree(nodes), tree)
})
test('a linear thread grows in three dimensions with one tip per question', () => {
  for (const n of [0, 1, 9, 200]) {
    const { nodes } = layout({
      title: 'test',
      turns: Array.from({ length: n }, (_, i) => turn('q' + i)),
      branches: [],
    })
    const shoots = [...growTree(nodes).values()]
    assert.equal(shoots.length, n)
    for (const shoot of shoots) {
      assert.equal(shoot.step.lane, 0)
      assert.equal(shoot.step.fork, undefined)
      assert.deepEqual(shoot.leaf, shoot.stem[3])
    }
    assert.equal(new Set(shoots.map((s) => s.leaf.join(','))).size, n)
    assert.ok(shoots.every((s) => s.stem.flat().every(Number.isFinite) && s.leaf.every(Number.isFinite)))
    for (let i = 1; i < n; i++) {
      assert.deepEqual(shoots[i - 1].stem[3], shoots[i].stem[0])
      assert.ok(shoots[i].stem[3][1] > shoots[i - 1].stem[3][1])
    }
    if (n > 2) {
      assert.ok(shoots.some((s) => s.leaf[2] < 0))
      assert.ok(shoots.some((s) => s.leaf[2] > 0))
    }
  }
})

test('a fork at the last question has its own lane even before the main chat continues', () => {
  const steps = [turn('a'), turn('b'), turn('c', 'side'), turn('d', 'side')]
  const branches = [fork('side', 'b')]
  const tree = growTree(layout({ title: 'test', turns: steps, branches }).nodes)
  assert.deepEqual(tree.get('c')!.stem[0], tree.get('b')!.leaf)
  assert.ok(Math.abs(tree.get('c')!.leaf[0] - tree.get('b')!.leaf[0]) > 1)
  assert.deepEqual(tree.get('d')!.stem[0], tree.get('c')!.leaf)
  const extended = growTree(layout({ title: 'test', turns: [...steps, turn('e')], branches }).nodes)
  assert.deepEqual(extended.get('e')!.stem[0], tree.get('b')!.leaf)
  assert.deepEqual(extended.get('c')!.leaf, tree.get('c')!.leaf)
  assert.equal([...extended.values()].filter((s) => s.step.fork).length, 1)
})
