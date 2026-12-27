import test from 'node:test'
import assert from 'node:assert/strict'
import { byTopic, layout, project, type Step } from '../src/state/graph'
import { visualizers } from '../../tree/index'
const growTree = (nodes: Map<string, Step>) => project(nodes, visualizers[0].grow)
const growCrown = (nodes: Map<string, Step>) => project(nodes, visualizers[1].grow)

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

test('only real thoughts sprout leaves, anchored between the question and its parent', () => {
  const { nodes } = layout({
    title: 'test',
    turns: [turn('a'), turn('b'), turn('c', 'side'), turn('d', 'side')],
    branches: [fork('side', 'a'), fork('empty', 'b')],
  })
  const bare = growTree(nodes)
  for (const shoot of bare.values()) assert.deepEqual(shoot.petioles, [])
  const idea = { kind: 'model' as const, text: 'Модель', side: 'answer' as const, quote: 'пример', start: 1 }
  nodes.get('a')!.ideas = [idea]
  nodes.get('c')!.ideas = [idea, { ...idea, kind: 'note', text: 'Моя заметка' }, idea]
  const grown = growTree(nodes)
  for (const [id, shoot] of grown) {
    assert.deepEqual(shoot.stem, bare.get(id)!.stem)
    assert.equal(shoot.petioles.length, shoot.step.ideas?.length ?? 0)
    let prev = shoot.stem[0][1]
    for (const curve of shoot.petioles) {
      assert.ok(curve.flat().every(Number.isFinite))
      assert.ok(curve[0][1] > prev && curve[0][1] < shoot.leaf[1])
      assert.notDeepEqual(curve[0], curve[3])
      prev = curve[0][1]
    }
  }
  const { stem, petioles } = grown.get('c')!
  // The middle thought lies on the cubic at t=0.5, not its straight chord.
  for (const i of [0, 1, 2]) {
    const mid = (stem[0][i] + 3 * stem[1][i] + 3 * stem[2][i] + stem[3][i]) / 8
    assert.ok(Math.abs(petioles[1][0][i] - mid) < 1e-9)
  }
})

test('the original crown grows question twigs, keeping fork junctions and empty branches attached', () => {
  const { nodes } = layout({
    title: 'test',
    turns: [turn('a'), turn('b'), turn('c'), turn('d', 'side'), turn('e', 'side'), turn('f', 'side')],
    branches: [fork('side', 'b'), fork('empty', 'e')],
  })
  nodes.get('a')!.ideas = [{ kind: 'note', side: 'answer', text: 'личное', quote: 'ответ', start: 0 }]
  const lines = growTree(nodes)
  const crown = growCrown(nodes)
  assert.deepEqual([...lines.keys()], [...crown.keys()])
  assert.equal(lines.get('a')!.petioles.length, 1)
  assert.deepEqual(crown.get('a')!.petioles, [])
  for (const [id, shoot] of crown) {
    assert.equal(shoot.step, nodes.get(id))
    if (shoot.step.parent) assert.deepEqual(shoot.stem[0], crown.get(shoot.step.parent)!.stem[3])
    if (id === 'a' || id === 'd') {
      assert.deepEqual(shoot.twig![0], shoot.stem[3])
      assert.deepEqual(shoot.leaf, shoot.twig![3])
      assert.notDeepEqual(shoot.leaf, shoot.stem[3])
    } else {
      assert.equal(shoot.twig, undefined)
      assert.deepEqual(shoot.leaf, shoot.stem[3])
    }
  }
  assert.deepEqual(growTree(nodes), lines)
  assert.deepEqual(growCrown(nodes), crown)
})

test('standalone API and the chat project the same geometry without passing messages to layouts', async () => {
  const { readTree, topology } = await import('../../tree/index')
  const doc = readTree({
    format: 'kepos.tree/v1',
    title: 'secret',
    turns: [{ id: 'a', branch: 'root', question: 'secret', answer: 'secret' }],
    branches: [{ ...fork('side', 'a'), parent: 'root', start: 0 }],
  })
  const { nodes } = layout({
    title: doc.title,
    turns: doc.turns.map(({ id, branch, question, answer }) => ({
      id,
      branch,
      question,
      preview: answer,
      notes: 0,
    })),
    branches: doc.branches,
  })
  const shape = topology(doc).nodes
  for (const renderer of visualizers) {
    const expected = renderer.grow(shape)
    const projected = project(nodes, (input) => {
      assert.deepEqual(input, shape)
      assert.doesNotMatch(JSON.stringify([...input.values()]), /secret|quote|answer|question|title/)
      return renderer.grow(input)
    })
    for (const [id, { step, ...geometry }] of projected) {
      assert.deepEqual(geometry, expected.get(id))
      assert.equal(step, nodes.get(id))
    }
  }
})

test('a third-party layout renders a portable SVG with no identifiers or text', async () => {
  const { createTree, topology, treeSvg } = await import('../../tree/index')
  const doc = createTree('private', { id: 'internal', question: 'private', answer: '<script>' })
  const { nodes } = topology(doc)
  const svg = treeSvg(nodes, {
    id: 'sample',
    label: 'Sample',
    hint: '',
    legend: '',
    grow: (rows) =>
      new Map(
        [...rows.keys()].map((id) => [
          id,
          {
            stem: [
              [0, 0, 0],
              [0, 1, 0],
              [1, 1, 0],
              [1, 2, 0],
            ],
            leaf: [1, 2, 0],
            petioles: [],
          },
        ]),
      ),
  })
  assert.match(svg, /M0,0C0,-1 1,-1 1,-2/)
  assert.match(svg, /data-index="0"/)
  assert.doesNotMatch(svg, /internal|private|script/)
})

test('topic projections share a base, keep real targets and leave new questions accessible', () => {
  const graph = {
    title: 'test',
    turns: [turn('a'), turn('b'), turn('c', 'f'), turn('new')],
    branches: [fork('f', 'b')],
  }
  const original = layout(graph).nodes
  const { nodes, remaining } = byTopic(graph, original, [
    { title: 'One', turns: ['a', 'c'] },
    { title: 'Two', turns: ['b'] },
  ])
  assert.equal(remaining, 1)
  assert.equal(nodes.get('new')?.topic, 'Без разбора')
  assert.equal(nodes.get('c')?.branch, 'f')
  assert.equal(nodes.get('c')?.parent, 'a')
  assert.equal(original.get('c')?.parent, 'b')
  for (const grow of [growTree, growCrown]) {
    const geometry = grow(nodes)
    assert.equal(geometry.size, 4)
    for (const key of ['a', 'b', 'new']) assert.deepEqual(geometry.get(key)?.stem[0], [0, 0, 0])
    assert.deepEqual(geometry.get('a')?.stem[3], geometry.get('c')?.stem[0])
    for (const { stem, leaf } of geometry.values())
      assert.ok([...stem.flat(), ...leaf].every(Number.isFinite))
  }
})

test('standalone v2 renderer matches Kepos geometry, including new questions outside topic groups', async () => {
  const { parseTree, stringifyTree, sceneSvg, treeScene, appendTurn, maxBytes } =
    await import('../../tree/index')
  const { compactIdea } = await import('../../tree/scene')
  const { readFileSync } = await import('node:fs')
  const json = readFileSync(new URL('../../tree/example-v2.tree.json', import.meta.url), 'utf8')
  const shared = parseTree(json)
  assert.throws(() => parseTree(' '.repeat(maxBytes) + json))
  const doc = appendTurn(shared, { id: 'extra', branch: 'root', question: '?', answer: '!' })
  const graph = {
    ...doc,
    turns: doc.turns.map(({ id, branch, question, answer, ideas }) => ({
      id,
      branch,
      question,
      preview: answer,
      notes: 0,
      ideas: ideas?.map((idea) => ({ ...idea, kind: 'model' as const, side: 'answer' as const })),
    })),
  }
  const original = layout(graph).nodes
  const grouped = byTopic(graph, original, doc.topics!).nodes
  for (const renderer of visualizers) {
    for (const structure of ['original', 'topics'] as const) {
      const scene = treeScene(doc, { visualizer: renderer, structure })
      const app = project(structure === 'original' ? original : grouped, renderer.grow)
      for (const [id, { step, ...geometry }] of app) {
        assert.deepEqual(scene.geometry.get(id), {
          ...geometry,
          petioles: geometry.petioles.map(compactIdea),
        })
        assert.equal(scene.nodes.get(id)?.parent, step.parent)
      }
      assert.equal(scene.geometry.size, doc.turns.length)
    }
  }
  const svg = sceneSvg(treeScene(doc))
  assert.equal((svg.match(/data-idea=/g) ?? []).length, 3)
  assert.equal(sceneSvg(treeScene(parseTree(stringifyTree(doc)))), svg)
  assert.doesNotMatch(svg, /Фототропизм|q1|дерев/)
})
