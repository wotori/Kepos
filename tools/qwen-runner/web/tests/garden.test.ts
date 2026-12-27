import test from 'node:test'
import assert from 'node:assert/strict'
import { windField } from '../src/owner/gardenWind'
import { arrangement, crownRenderer, gardenTopology, silhouette } from '../src/owner/gardenLayout'
import { calendar, gardenSpace, type Plant } from '../src/owner/gardenSpace'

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

test('3D day lanes follow local midnight, wrap long days, retain forks and keep undated trees', () => {
  const make = (id: string, createdAt?: number): Plant => ({
    chat: {
      id,
      label: id,
      createdAt,
      questions: 3,
      branches: [{ id: 'b', title: 'Fork', parent: 'root', forkAt: 1, questions: 1 }],
    },
    branch: 'b',
  })
  const midnight = new Date(2026, 0, 1).getTime()
  const plants = [
    make('unknown'),
    make('old', midnight - 1),
    ...Array.from({ length: 9 }, (_, i) => make('t' + i, midnight + i)),
  ]
  const days = calendar(plants)
  assert.equal(days.size, 3)
  assert.equal([...days.values()][0][0].chat.id, 't8')
  for (const aspect of [0.4, 2]) {
    const scene = gardenSpace(days, aspect)
    const trees = scene.lanes.flatMap((row) => row.trees)
    assert.equal(trees.length, 11)
    assert.equal(trees.at(-1)?.chat.id, 'unknown')
    assert.equal(trees[0].shoots.filter((s) => s.fork).length, 1)
    assert.ok(trees[0].base[2] > trees[9].base[2])
    assert.deepEqual(
      scene.lanes.filter((row) => row.label).map((row) => row.year),
      [2026, 2025, undefined],
    )
    assert.equal(new Set(trees.map((t) => String(t.base))).size, plants.length)
    assert.ok(scene.frame.fit(320, 500) > 0)
  }
})

test('garden shows saved themes plus unclassified questions without inventing forks', () => {
  const chat = { id: 'chat', label: 'Tree', questions: 7, branches: [], topicSizes: [2, 4] }
  const original = silhouette(chat)!
  const themed = silhouette(chat, true)!
  assert.equal(themed.dots.split('M').length - 1, 7)
  assert.equal(themed.junctions, '')
  assert.notEqual(original.stems, themed.stems)
  const days = calendar([{ chat, branch: 'root' }])
  const shoots = gardenSpace(days, 1, true).lanes[0].trees[0].shoots
  assert.equal(shoots.length, 7)
  assert.equal(shoots.filter((s) => s.stem[0].every((n) => n === 0)).length, 3)
})

test('wind bends a shared crown smoothly from a fixed root and returns to its stored geometry', () => {
  for (let tick = 0; tick < 240; tick++) {
    const bend = windField(8, 0.37, tick / 10)
    assert.deepEqual(bend([0, 0, 0]), [0, 0, 0])
    const offset = (y: number) => {
      const [x, , z] = bend([0, y, 0])
      return Math.hypot(x, z)
    }
    assert.ok(offset(0.01) < 0.00001)
    assert.ok(offset(8) < 0.46)
  }
  const draw = crownRenderer({
    id: 'one',
    label: 'Test',
    questions: 5,
    branches: [{ id: 'b', parent: 'root', forkAt: 2, title: 'Fork', questions: 1 }],
  })!
  const rest = draw()
  const moving = draw(0.8)
  assert.notEqual(moving.stems, rest.stems)
  assert.notEqual(moving.twigs, rest.twigs)
  assert.notEqual(moving.stems, draw(2).stems)
  assert.deepEqual(draw(), rest)
  for (const tip of moving.dots.split('M').slice(1)) {
    const point = tip.split('m')[0]
    assert.ok((moving.stems + moving.twigs).includes(point))
  }
  assert.ok(moving.dots.includes(moving.junctions.split('m')[0]))
})
