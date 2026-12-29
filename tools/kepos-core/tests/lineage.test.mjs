// Real SQLite repository and release Rust process. The JS begin() remains
// the reference for prompt construction and the host owns every commit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../../qwen-runner/history.mjs'
import { beginNative } from '../../qwen-runner/kepos/core-history.mjs'

const question = 'Уточним 🌱'
const quoted = (quote, prompt) => 'Цитата из беседы для уточнения: «' + quote + '»\n\n' + prompt
const pair = (id, branch = 'root') => ({ id, branch, question: 'q-' + id, answer: 'a-' + id })
const fork = (id, parent, at, opts = {}) => ({
  id,
  title: id,
  parent,
  at,
  side: 'answer',
  start: 0,
  quote: 'a-' + at,
  ...opts,
})

function fixture(t, depth = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-lineage-'))
  const chats = history(dir)
  t.after(() => {
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id } = chats.importTree({
    format: 'kepos.tree/v1',
    title: 'Проверка родословной',
    turns: [
      pair('r0'),
      pair('r1'),
      pair('private-root'),
      ...Array.from({ length: depth }, (_, i) => pair('p' + (i + 1), 'parent')),
      pair('private-parent', 'parent'),
      pair('leaf', 'child'),
      // Larger than one stdio frame. Selecting a path needs only topology.
      { ...pair('private-sibling', 'other'), answer: 'x'.repeat(280000) },
    ],
    branches: [
      fork('parent', 'root', 'r1'),
      fork('child', 'parent', 'p' + depth, { side: 'question', quote: 'q-p' + depth }),
      fork('other', 'parent', 'p1'),
      fork('empty', 'root', 'r0', { folder: 'child' }),
      fork('comparison', 'child', 'leaf', { variant: true }),
    ],
  })
  const view = chats.edit('/read', { id })
  const branches = Object.fromEntries(view.branches.map((b) => [b.title, b.id]))
  const note = { id, at: view.turns[0].id, side: 'answer', start: 0, quote: 'a-r0', text: 'private-note' }
  chats.edit('/note', note)
  async function begin(branch) {
    const input = { id, branch, model: 'fake', question, replyLength: { mode: 'short', tokens: 72 } }
    const js = chats.begin(input)
    const rust = await beginNative(chats, input, new AbortController().signal)
    for (const key of ['messages', 'maxTokens', 'previous', 'destination'])
      assert.deepEqual(rust[key], js[key], key)
    assert.doesNotMatch(JSON.stringify(rust.messages), /private-|x{100}/)
    return rust
  }
  return { chats, id, branches, note, begin }
}

test('nested forks stop at each middle anchor and add each quote exactly once', async (t) => {
  const { branches, begin } = fixture(t)
  const child = await begin(branches.child)
  assert.deepEqual(
    child.messages.slice(1).map((m) => m.content),
    [
      'q-r0',
      'a-r0',
      'q-r1',
      'a-r1',
      quoted('a-r1', 'q-p1'),
      'a-p1',
      'q-p2',
      'a-p2',
      quoted('q-p2', 'q-leaf'),
      'a-leaf',
      question,
    ],
  )
  assert.equal(child.previous.question, 'q-leaf')
  const empty = await begin(branches.empty)
  assert.deepEqual(
    empty.messages.slice(1).map((m) => m.content),
    ['q-r0', 'a-r0', quoted('a-r0', question)],
  )
  assert.equal(empty.previous, undefined)
})

test('an empty comparison matches the parent prompt and does not inherit its active turn', async (t) => {
  const { branches, begin } = fixture(t)
  const parent = await begin(branches.child)
  const variant = await begin(branches.comparison)
  assert.equal(variant.previous, undefined)
  assert.deepEqual(variant.messages, parent.messages)
  variant.finish('Другой ответ')
  const resumed = await begin(branches.comparison)
  assert.equal(resumed.messages.at(-3).content, question)
  assert.equal(resumed.previous.answer, 'Другой ответ')
  assert.deepEqual((await begin(branches.child)).messages, parent.messages)
})

test('clip to twelve pairs after resolving ancestry without re-quoting a clipped parent', async (t) => {
  const { branches, begin } = fixture(t, 14)
  const { messages } = await begin(branches.child)
  assert.equal(messages.length, 26)
  assert.deepEqual(
    messages.filter((m) => m.role === 'user').map((m) => m.content),
    [...Array.from({ length: 11 }, (_, i) => 'q-p' + (i + 4)), quoted('q-p14', 'q-leaf'), question],
  )
})

test('the stale guard includes ancestors outside the twelve pairs sent to the model', async (t) => {
  const { chats, id, branches, begin } = fixture(t, 14)
  const stale = await begin(branches.child)
  const branch = branches.parent
  const turn = chats.edit('/read', { id, branch }).turns.find((t) => t.question === 'q-p2').id
  chats.edit('/delete-turn', { id, branch, turn, notes: [], last: false, confirm: true })
  assert.deepEqual((await begin(branches.child)).messages, stale.messages)
  assert.throws(() => stale.finish('Устаревший ответ'), /stale/)
})

test('concurrent notes survive but a competing answer blocks stale publication before any side effect', async (t) => {
  const { chats, id, branches, begin, note } = fixture(t)
  const first = await begin(branches.child)
  const stale = await begin(branches.child)
  chats.edit('/note', { ...note, text: 'private-concurrent' })
  first.finish('Сохранённый ответ')
  let published = false
  assert.throws(
    () =>
      stale.finish(() => {
        published = true
        return 'Устаревший ответ'
      }),
    /stale/,
  )
  assert.equal(published, false)
  const view = chats.edit('/read', { id, branch: branches.child })
  assert.equal(view.turns.at(-1).answer, 'Сохранённый ответ')
  assert.equal(view.notes.length, 2)
})
