import test from 'node:test'
import assert from 'node:assert/strict'
import { arrangement, gardenTopology, silhouette } from '../src/owner/gardenLayout'

test('garden trees preserve branch-local fork positions, including inherited and empty forks', () => {
  const chat = {
    id: 'one',
    label: 'Example',
    questions: 6,
    branches: [
      { id: 'a', title: 'A', parent: 'root', forkAt: 2, questions: 2 },
      { id: 'b', title: 'B', parent: 'a', forkAt: 2, questions: 1 },
      { id: 'c', title: 'C', parent: 'root', folder: 'b', forkAt: 1, questions: 0 },
    ],
  }
  const nodes = gardenTopology(chat)!
  assert.equal(nodes.size, 7)
  assert.equal(nodes.get('a/1')?.parent, 'root/2')
  assert.equal(nodes.get('b/1')?.parent, 'a/2')
  assert.equal(nodes.get('empty:c')?.parent, 'root/1')
  const shape = silhouette(chat)!
  assert.equal(shape.dots.split('M').length - 1, 6)
  assert.equal(shape.buds.split('M').length - 1, 1)
  assert.equal(shape.junctions.split('M').length - 1, 3)
  assert.deepEqual(shape, silhouette({ ...chat, label: 'Rename' }))
  assert.equal(silhouette({ ...chat, branches: [chat.branches[1]] }), undefined)
})

test('the garden overview fits large collections without dropping a partial last row', () => {
  for (const count of [0, 1, 12, 61, 500, 1500]) {
    for (const width of [320, 1280]) {
      const { spacing, columns, rise, rows } = arrangement(count, width, 570, 'fit')
      assert.ok(rows * rise <= 570)
      assert.ok(columns * spacing <= width)
      assert.equal(rows, Math.ceil(count / columns))
    }
  }
})
