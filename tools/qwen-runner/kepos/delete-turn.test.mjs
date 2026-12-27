import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../history.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-delete-turn-'))
  const store = history(dir)
  const other = history(dir)
  t.after(() => {
    other.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id, turn: first } = store.begin({ model: 'demo', question: 'Start' }).finish('Initial')
  const add = (question, branch = 'root') =>
    store.begin({ id, branch, question, model: 'demo' }).finish('Response ' + question).turn
  const read = (branch = 'root') => other.edit('/read', { id, branch })
  const anchor = (at) => ({ id, at, side: 'answer', quote: 'Response', start: 0 })
  const fork = (at) => store.edit('/branch', { ...anchor(at), title: 'Fork' }).branch
  const drop = (turn, options = {}) =>
    store.edit('/delete-turn', {
      id,
      branch: 'root',
      turn,
      confirm: true,
      notes: [],
      last: false,
      ...options,
    })
  return { store, other, id, first, add, read, anchor, fork, drop }
}

test('deleting a middle pair removes its annotations, ideas, topic and index entries but keeps later forks', (t) => {
  const { store, other, id, first, add, read, anchor, fork, drop } = fixture(t)
  const { turn } = store
    .begin({ id, model: 'demo', question: 'DiscardQuestion' })
    .finish('Response DiscardAnswer')
  const later = add('Later')
  const branch = fork(later)
  const child = add('Child', branch)
  const parent = store.edit('/note', { ...anchor(turn), text: 'DiscardNote', insight: true }).notes[0].id
  const { notes } = store.edit('/note', { ...anchor(turn), parent, text: 'DiscardReply' })
  store.edit('/note', { ...anchor(later), text: 'Keep' })
  store.ideaRequest({ id, turn }).apply(JSON.stringify([{ text: 'DiscardIdea', quote: 'DiscardAnswer' }]))
  store.reflectionRequest({ id }).apply(
    JSON.stringify([
      { title: 'Keep topic', questions: [1, 3, 4] },
      { title: 'DiscardTopic', questions: [2], tags: ['DiscardTag'] },
    ]),
  )
  assert.equal(other.sessions().chats[0].insights, 1)
  assert.equal(other.search('DiscardAnswer')[0].turn, turn)

  const result = drop(turn, { notes: notes.map((n) => n.id) })
  assert.deepEqual(result, read())
  assert.deepEqual(
    result.turns.map((row) => row.id),
    [first, later],
  )
  assert.deepEqual(
    result.notes.map((n) => n.text),
    ['Keep'],
  )
  assert.deepEqual(
    read(branch).turns.map((row) => row.id),
    [first, later, child],
  )
  const summary = other.sessions().chats[0]
  assert.equal(summary.insights, undefined)
  assert.equal(summary.questions, 3)
  assert.equal(summary.branches[0].forkAt, 2)
  assert.deepEqual(summary.labels.tags, ['Keep topic'])
  assert.deepEqual(other.search('Discard'), [])
  assert.equal(other.search('Later')[0].turn, later)
  const graph = other.graph(id, true)
  assert.deepEqual(graph.topics, [{ title: 'Keep topic', turns: [first, later, child] }])
  const doc = other.exportTree(id, { layout: 'lines', structure: 'topics' })
  assert.equal(doc.branches[0].at, doc.turns[1].id)
  const { messages } = other.begin({ id, branch, question: 'Continue', model: 'demo' })
  assert.match(JSON.stringify(messages), /Later/)
  assert.doesNotMatch(JSON.stringify({ graph, doc, messages, result, summary }), /Discard/)
})

test('fork anchors and inherited pairs are protected, an empty child branch remains usable', (t) => {
  const { id, first, add, read, fork, drop, other } = fixture(t)
  const at = add('Anchor')
  const branch = fork(at)
  const child = add('Child', branch)
  const before = read(branch)
  assert.throws(() => drop(at))
  assert.throws(() => drop(first, { branch }))
  assert.throws(() => drop(child))
  assert.deepEqual(read(branch), before)
  const result = drop(child, { branch })
  assert.equal(result.branch, branch)
  assert.deepEqual(
    result.turns.map((row) => row.id),
    [first, at],
  )
  assert.equal(other.sessions().chats[0].branches[0].questions, 0)
  assert.equal(other.exportTree(id).branches.length, 1)
  const next = add('Followup', branch)
  assert.deepEqual(
    read(branch).turns.map((row) => row.id),
    [first, at, next],
  )
})

test('invalid payloads and old delete routes cannot escalate a turn deletion to a chat deletion', (t) => {
  const { id, first, store, add, read, drop } = fixture(t)
  add('Keep')
  const before = read()
  for (const invalid of [
    { confirm: false },
    { confirm: 1 },
    { last: true },
    { last: undefined },
    { id: undefined },
    { branch: undefined },
    { branch: 'missing' },
    { note: 'unexpected' },
    { cut: {} },
    { notes: undefined },
    { notes: 'x' },
    { notes: ['missing'] },
    ...[undefined, '', null, 123, 'missing'].map((turn) => ({ turn })),
  ])
    assert.throws(() => drop(first, invalid))
  assert.throws(() => store.edit('/delete', { id, branch: 'root', turn: first, confirm: true }))
  assert.deepEqual(read(), before)
})

test('confirmation requires the same note IDs, including concurrent additions and replacements', (t) => {
  const { id, add, anchor, other, drop, read } = fixture(t)
  const turn = add('Example')
  const note = (text) => other.edit('/note', { ...anchor(turn), text }).notes.at(-1).id
  const old = note('Old')
  const keep = note('Keep')
  assert.throws(() => drop(turn, { notes: [old] }))
  assert.throws(() => drop(turn, { notes: [keep, keep] }))
  other.edit('/delete', { id, note: old, confirm: true })
  const fresh = note('Fresh')
  assert.throws(() => drop(turn, { notes: [old, keep] }))
  assert.deepEqual(
    read().notes.map((n) => n.id),
    [keep, fresh],
  )
  assert.equal(drop(turn, { notes: [keep, fresh] }).notes.length, 0)
})

test('deleting the first pair refreshes generated titles and preserves manual names', (t) => {
  const { store, other, id, first, add, anchor, drop } = fixture(t)
  const second = add('Second')
  const third = add('Third')
  store.titleRequest({ id, turn: first }).apply('Discard title')
  assert.equal(other.list()[0].label, 'Discard title')
  drop(first)
  assert.equal(other.list()[0].label, 'Second')
  other.edit('/rename', { id, title: 'Personal name' })
  drop(second)
  assert.equal(other.exportTree(id).title, 'Personal name')
  const { branch } = store.edit('/branch', { ...anchor(third), question: 'Old question' })
  const child = add('Old question', branch)
  add('Updated question', branch)
  store.titleRequest({ id, branch, turn: child }).apply('Old title')
  drop(child, { branch })
  assert.equal(other.exportTree(id).branches[0].title, 'Updated question')
})

test('the last pair needs explicit chat removal consent, which becomes stale if the chat grows', (t) => {
  const { id, first, other, add, read, drop } = fixture(t)
  assert.throws(() => drop(first))
  const next = add('Second')
  assert.throws(() => drop(first, { last: true }))
  drop(next)
  assert.throws(() => drop(next, { last: true }))
  assert.equal(read().turns[0].id, first)
  assert.deepEqual(drop(first, { last: true }), { deleted: true })
  assert.throws(() => other.edit('/read', { id }))
  assert.deepEqual(other.list(), [])
  assert.deepEqual(other.search('Initial'), [])
})

test('deleting an earlier pair invalidates late work even with an unchanged final turn', (t) => {
  const { id, add, other, drop, read } = fixture(t)
  const turn = add('Discard')
  const last = add('Later')
  const reply = other.begin({ id, model: 'demo', question: 'Pending' })
  const extraction = other.ideaRequest({ id, turn })
  const reflection = other.reflectionRequest({ id })
  drop(turn)
  let published = false
  assert.throws(
    () =>
      reply.finish(() => {
        published = true
        return 'Stale'
      }),
    /stale/,
  )
  assert.equal(published, false)
  assert.throws(() => extraction.apply('[]'), /stale/)
  assert.throws(() => reflection.apply('[{"title":"Old topic","questions":[1,2,3]}]'), /stale/)
  assert.equal(read().turns.at(-1).id, last)
})
