import test from 'node:test'
import assert from 'node:assert/strict'
import { createTree, appendTurn, forkTree, context, path, readTree } from '../tree/document.mjs'
import { conversations } from './conversations.mjs'

const base = createTree('Сигнал', { id: 'first', question: 'Интерфейсы?', answer: 'RS-485' })
const next = appendTurn(base, { id: 'later', branch: 'root', question: 'Дальше?', answer: 'Другой вопрос' })
const side = forkTree(next, {
  id: 'line',
  title: 'Сравнение',
  at: 'first',
  side: 'answer',
  start: 0,
  quote: 'RS-485',
})
const tree = appendTurn(side, { branch: 'line', id: 'detail', question: 'Отличия?', answer: 'Два провода' })
const nested = forkTree(tree, {
  folder: 'line',
  id: 'another',
  title: 'Проверка',
  at: 'first',
  side: 'question',
  start: 0,
  quote: 'Интерфейсы?',
})

function fixture() {
  let i = 0
  const rows = new Map()
  const store = conversations(
    { load: (id) => structuredClone(rows.get(id)), save: (chat) => rows.set(chat.id, structuredClone(chat)) },
    () => 'local-' + ++i,
  )
  return { store, rows }
}
test('portable edits keep prior snapshots and limit model context to the exact fork point', () => {
  assert.equal(base.turns.length, 1)
  assert.equal(next.branches.length, 0)
  assert.deepEqual(
    path(nested, 'line').map((t) => t.id),
    ['first', 'detail'],
  )
  assert.deepEqual(
    context(nested, 'another', 'Test').map((t) => t.content),
    ['Интерфейсы?', 'RS-485', 'Цитата из беседы для уточнения: «Интерфейсы?»\n\nTest'],
  )
  assert.throws(() => appendTurn(tree, { ...tree.turns[0], id: 'invalid', branch: 'missing' }))
})
test('new IDs on every import, safe export, inherited folder and exact context survive two transfers', () => {
  const { store, rows } = fixture()
  const { id } = store.importTree(nested)
  const chat = rows.get(id)
  chat.notes.push({ text: 'private' })
  chat.turns[0].ideas = [{ text: 'private' }]
  chat.turns[0].model = 'private'
  const exported = store.exportTree(id)
  assert.doesNotMatch(JSON.stringify(exported), /private|local-|notes|ideas|model/)
  const clone = store.importTree(JSON.parse(JSON.stringify(exported)))
  assert.notEqual(id, clone.id)
  assert.deepEqual(store.exportTree(clone.id), exported)
  const copy = rows.get(clone.id)
  assert.notEqual(chat.turns[0].id, copy.turns[0].id)
  const [outer, inner] = copy.branches
  assert.equal(inner.folder, outer.id)
  assert.equal(inner.parent, 'root')
  assert.equal(inner.at, copy.turns[0].id)
  const job = store.begin({ ...clone, branch: inner.id, question: 'Test', model: 'local' })
  assert.deepEqual(job.messages.slice(1), context(nested, 'another', 'Test'))
  job.finish('Ok')
  assert.equal(rows.get(id).turns.length, 3)
  assert.equal(rows.get(clone.id).turns.length, 4)
})
test('reject unknown fields, duplicate IDs, unsafe references, cycles and oversized data before saving', () => {
  const { store, rows } = fixture()
  for (const mutate of [
    (doc) => (doc.format = 'kepos.tree/v2'),
    (doc) => (doc.turns[0].model = 'x'),
    (doc) => (doc.id = 'overwrite'),
    (doc) => (doc.branches[1].id = 'line'),
    (doc) => (doc.turns[1].id = 'first'),
    (doc) => doc.turns.reverse(),
    (doc) => (doc.turns[0].branch = 'line'),
    (doc) => (doc.branches[0].parent = 'line'),
    (doc) => (doc.branches[1].folder = 'another'),
    (doc) => (doc.branches[1].at = 'later'),
    (doc) => (doc.branches[0].side = 'system'),
    (doc) => (doc.turns[0].answer = 'x'.repeat(500001)),
    (doc) => (doc.turns[0].question = 'x'.repeat(8001)),
    (doc) => (doc.branches[0].start = -1),
    (doc) => (doc.turns = Array(201).fill(doc.turns[0])),
  ]) {
    const invalid = structuredClone(nested)
    mutate(invalid)
    assert.throws(() => store.importTree(invalid))
  }
  assert.throws(() => readTree(null))
  assert.equal(rows.size, 0)
})

test('v2 shares verified citations and reflection only on request and remaps every topic ID', () => {
  const { store, rows } = fixture()
  const { id } = store.importTree(nested)
  const original = rows.get(id)
  original.turns[0].ideas = [{ text: 'Линия', quote: 'RS-485', start: 0, private: 'removed' }]
  original.turns[1].ideas = []
  original.notes.push({ text: 'removed' })
  original.topics = [{ title: 'Сигнал', turns: [original.turns[0].id, original.turns[2].id] }]
  const view = { layout: 'lines', structure: 'topics' }
  const shared = store.exportTree(id, view)
  assert.equal(shared.format, 'kepos.tree/v2')
  assert.doesNotMatch(JSON.stringify(shared), /local-|removed|private|notes|model/)
  assert.equal(shared.turns[0].ideas[0].text, 'Линия')
  assert.deepEqual(shared.turns[1].ideas, [])
  assert.deepEqual(shared.topics[0].turns, ['q1', 'q3'])
  const clone = store.importTree(shared)
  const row = rows.get(clone.id)
  assert.deepEqual(row.topics[0].turns, [row.turns[0].id, row.turns[2].id])
  assert.deepEqual(row.treeView, view)
  assert.deepEqual(store.exportTree(clone.id, view), shared)
  assert.deepEqual(store.exportTree(clone.id), store.exportTree(id))
  assert.doesNotMatch(JSON.stringify(store.exportTree(clone.id)), /ideas|view|topics/)
  assert.deepEqual(context(row, row.branches[0].id, '?'), context(nested, 'line', '?'))
})

test('reject invalid shared views, extra fields, broken quotes and dangling or duplicate topic references', () => {
  const { store, rows } = fixture()
  const base = {
    ...nested,
    format: 'kepos.tree/v2',
    view: { layout: 'lines', structure: 'topics' },
    topics: [{ title: 'A', turns: ['first'] }],
  }
  for (const change of [
    (d) => (d.view.layout = 'https://example.invalid/renderer.js'),
    (d) => (d.view.code = 'script'),
    (d) => delete d.topics,
    (d) => d.topics[0].turns.push('missing'),
    (d) => d.topics.push({ title: 'B', turns: ['first'] }),
    (d) => (d.turns[0].ideas = [{ text: 'ok', quote: 'RS', start: 1 }]),
    (d) => (d.turns[0].ideas = [{ text: 'ok', quote: 'RS', start: 0, note: 'no' }]),
    (d) => (d.turns[0].ideas = Array(4).fill({ text: 'ok', quote: 'RS', start: 0 })),
    (d) => (d.format = 'kepos.tree/v1'),
    (d) => (d.format = 'kepos.tree/v3'),
  ]) {
    const doc = structuredClone(base)
    change(doc)
    assert.throws(() => store.importTree(doc))
  }
  assert.equal(rows.size, 0)
})
