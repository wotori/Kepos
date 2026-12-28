import test from 'node:test'
import assert from 'node:assert/strict'
import type { GraphData, Summary } from '../src/api/owner'
import { hitRegions, nearby, placement, specimen } from '../src/owner/walk/geometry'

const chat: Summary = {
  id: 'one',
  label: 'Свет',
  questions: 4,
  branches: [
    { id: 'fork', title: 'Волны', parent: 'root', forkAt: 1, questions: 2 },
    { id: 'quiet', title: 'Цвет', parent: 'root', folder: 'fork', forkAt: 2, questions: 0 },
  ],
}
const graph: GraphData = {
  title: chat.label,
  turns: ['root', 'fork', 'root', 'fork'].map((branch, i) => ({
    branch,
    id: 't' + i,
    question: 'Вопрос ' + i,
    preview: 'Ответ ' + i,
    notes: 0,
  })),
  branches: chat.branches.map((b) => ({
    id: b.id,
    title: b.title,
    side: 'question',
    quote: 'Вопрос',
    at: b.id === 'fork' ? 't0' : 't2',
  })),
}

test('walk keeps each chat unique while circling the path, including filtered singletons', () => {
  for (const count of [1, 2, 3, 7, 9, 10, 1350]) {
    const all = new Set()
    for (let i = 0; i < count; i++) {
      const group = nearby(i, count)
      assert.equal(new Set(group.map((p) => p.index)).size, Math.min(count, 9))
      all.add(group.find((p) => p.slot === 0)!.index)
      for (const { slot, index } of group) {
        assert.ok(index >= 0 && index < count)
        const { x, y, h } = placement(slot, chat, count)
        assert.ok(x > 0 && x < 100 && y > 0 && y < 100 && h > 0 && h <= 1)
      }
    }
    assert.equal(all.size, count)
  }
})

test('walk binds leaves to exact turns across interleaved branches and empty forks', () => {
  const shape = specimen(chat, false, graph)!
  assert.deepEqual(
    shape.leaves.filter((p) => p.turn).map((p) => p.id),
    ['t0', 't1', 't2', 't3'],
  )
  assert.deepEqual(
    shape.leaves.filter((p) => p.empty).map((p) => p.id),
    ['empty:quiet'],
  )
  assert.equal(shape.leaves.find((p) => p.id === 't1')?.turn?.branch, 'fork')
  const trace = shape.trace('t3')
  assert.equal(trace.split('M').length, 2)
  assert.equal(trace.split('C').length - 1, 3)
  assert.ok(shape.leaves.every((p) => p.x > 0 && p.x < 1000 && p.y > 0 && p.y < 1000))
  assert.notDeepEqual(shape.draw().points, shape.draw(3).points)
  assert.ok(specimen(chat, false)!.leaves.every((p) => !p.turn))
})

test('reflected walk keeps original question IDs and the unclassified remainder', () => {
  const snapshot = { ...graph, topics: [{ title: 'Цвет', turns: ['t3', 't2'] }] }
  const tree = specimen(chat, true, snapshot)!
  assert.deepEqual(
    tree.leaves.map((p) => p.turn?.id),
    ['t3', 't2', 't0', 't1'],
  )
  assert.equal(tree.leaves[0].turn?.branch, 'fork')
  assert.equal(graph.turns[0].id, 't0')
})

test('touch areas in a dense tree meet midway, even when the viewport changes', () => {
  const points = [
    { x: 100, y: 100 },
    { x: 120, y: 100 },
    { x: 800, y: 800 },
  ]
  const [a, b, c] = hitRegions(points, 300, 500)
  assert.match(a, /18\.00px /)
  assert.match(b, /12\.00px /)
  assert.equal(c, '')
  assert.deepEqual(hitRegions(points, 2400, 500), ['', '', ''])
})
