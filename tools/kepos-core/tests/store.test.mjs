// Real owner and SQLite worker with a deterministic barrier between the
// worker's snapshot and its delivery to a client. No private profile required.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { history } from '../../qwen-runner/history.mjs'
import { createHistoryReader } from '../../qwen-runner/kepos/core-store.mjs'
import { CoreTransportError } from '../../qwen-runner/kepos/core-wire.mjs'
import { conversationView } from '../../qwen-runner/kepos/conversations.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-reader-'))
  const chats = history(dir)
  const launches = []
  const frames = []
  const reader = createHistoryReader(dir, chats, (binary, args, options) => {
    const child = spawn(binary, args, options)
    launches.push({ binary, args, options, child })
    const write = child.stdin.write
    child.stdin.write = function (line, ...rest) {
      frames.push(JSON.parse(line))
      return write.call(this, line, ...rest)
    }
    return child
  })
  t.after(() => {
    reader.stop()
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, chats, launches, frames, reader }
}

test('one isolated worker streams large history and receives no arbitrary request fields', async (t) => {
  const { dir, chats, launches, frames, reader } = fixture(t)
  const answer = '🌱'.repeat(70000)
  const { id } = chats
    .begin({ model: 'private-provider', question: 'private-input' })
    .finish(answer, { seconds: 0.12345678901234568 })
  const { dev, ino } = chats.readStamp()
  assert.equal(launches.length, 0)
  const [view, rows, search] = await Promise.all([
    reader.read({ id, sql: 'private-sql', path: 'private-path' }),
    reader.sessions(),
    reader.search('input'),
  ])
  assert.equal(view.turns[0].answer, answer)
  assert.deepEqual(view, chats.edit('/read', { id }))
  assert.equal(rows.chats[0].id, id)
  assert.equal(search[0].id, id)
  assert.equal(launches.length, 1)
  const { binary, args, options } = launches[0]
  assert.equal(basename(binary), 'kepos-store')
  assert.deepEqual(args, ['serve', dev, ino])
  assert.equal(options.cwd, dir)
  assert.equal(options.shell, false)
  assert.deepEqual(options.env, {})
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore'])
  assert.doesNotMatch(JSON.stringify(frames), /private-/)
  assert.equal(frames.filter((frame) => frame.event?.type === 'history').length, 3)
  assert.deepEqual(
    frames.map((f) => f.op),
    Array(4).fill(['open', 'close']).flat(),
  )
})

test('a removed chat is not returned when layout finishes after deletion', async (t) => {
  const { chats, reader } = fixture(t)
  const { id } = chats.begin({ model: 'fake', question: 'old' }).finish('stale')
  await assert.rejects(
    reader.graph(id, true, t.signal, async (graph) => {
      chats.edit('/delete', { id, confirm: true })
      return graph
    }),
    { code: 'ENOENT' },
  )
})

test('a cancelled queued read never enters the worker', async (t) => {
  const { frames, reader } = fixture(t)
  const controller = new AbortController()
  const first = reader.sessions()
  const second = reader.search('cancelled', controller.signal)
  controller.abort()
  await Promise.all([first, assert.rejects(second, { name: 'AbortError' })])
  assert.equal(frames.filter((f) => f.event?.type === 'history').length, 1)
})

test('in-flight reads observe a rename by this owner and a deletion by a second owner', async (t) => {
  const { dir, chats, launches, reader } = fixture(t)
  const { id } = chats.begin({ model: 'fake', question: 'old' }).finish('stale')
  const writer = history(dir)
  try {
    await reader.ready()
    const { stdout } = launches[0].child
    stdout.once('data', () => chats.edit('/rename', { id, title: 'new' }))
    assert.equal((await reader.read({ id })).title, 'new')
    stdout.once('data', () => writer.edit('/delete', { id, confirm: true }))
    await assert.rejects(reader.read({ id }), { code: 'ENOENT' })
    assert.deepEqual(await reader.search('stale'), [])
    assert.deepEqual(await reader.list(), [])
  } finally {
    writer.close()
  }
})

test('invalid input and cancellation are scoped, a failed worker does not replay a read', async (t) => {
  const { chats, launches, frames, reader } = fixture(t)
  const { id } = chats.begin({ model: 'fake', question: 'q' }).finish('a')
  await reader.ready()
  const { child } = launches[0]
  const controller = new AbortController()
  child.stdout.once('data', () => controller.abort())
  await assert.rejects(reader.read({ id }, controller.signal))
  await assert.rejects(reader.read({ id: '\ud800' }), /id/)
  await assert.rejects(reader.read({ id, branch: '\udfff' }), /branch/)
  await assert.rejects(reader.read({ id, branch: 'missing' }), /branch/)
  await assert.rejects(reader.read({ id: 'missing' }), { code: 'ENOENT' })
  assert.equal((await reader.sessions()).chats.length, 1)
  assert.equal(launches.length, 1)
  const closed = once(child, 'close')
  const write = child.stdin.write
  child.stdin.write = function (...args) {
    child.kill('SIGKILL')
    return write.apply(this, args)
  }
  await assert.rejects(reader.list(), CoreTransportError)
  await closed
  assert.equal(launches.length, 1)
  assert.equal(frames.filter((f) => f.event?.query?.request?.route === '/sessions').length, 1)
  assert.equal(frames.filter((f) => f.event?.query?.type === 'index').length, 1)
  assert.equal((await reader.read({ id })).id, id)
  assert.equal(launches.length, 2)
  reader.stop()
  await assert.rejects(reader.sessions(), CoreTransportError)
})

test('a broken project catalogue does not hide chats or relax schema checks', async (t) => {
  const { dir, chats, reader } = fixture(t)
  const { id } = chats.begin({ model: 'fake', question: 'q' }).finish('a')
  const db = new DatabaseSync(join(dir, 'kepos.sqlite'))
  try {
    db.exec('ALTER TABLE projects RENAME TO invalid_catalogue')
    assert.equal((await reader.list())[0].id, id)
    assert.equal((await reader.sessions()).projectError, true)
    db.exec('PRAGMA user_version=42')
    await assert.rejects(reader.sessions(), CoreTransportError)
  } finally {
    db.close()
  }
})

test('a mismatched branch projection cannot add, hide or reorder exchanges', () => {
  const chat = {
    turns: [
      { id: 'one', branch: 'root' },
      { id: 'two', branch: 'root' },
      { id: 'three', branch: 'fork' },
    ],
    branches: [{ id: 'fork', parent: 'root', at: 'one', title: 'Fork', quote: 'Quote' }],
    notes: [{ id: 'note', at: 'three', text: 'private' }],
  }
  for (const path of [[0, 2], [0], [0, 1, 2], [1, 0], [0, 0], [0, 1.1]])
    assert.throws(() => conversationView(chat, 'root', path), /branch/)
  assert.deepEqual(conversationView(chat, 'root', [0, 1]).notes, [])
})

test('prompt reads handle a competing append, a deletion and old UTF-16 before inference', async (t) => {
  const { dir, chats, reader, frames, launches } = fixture(t)
  const { id } = chats.begin({ model: 'private-model', question: 'private-input' }).finish('first')
  const writer = history(dir)
  try {
    await reader.ready()
    const { stdout } = launches[0].child
    stdout.once('data', () => writer.begin({ id, model: 'm', question: 'second' }).finish('new'))
    assert.equal(await reader.prompt(id, 'root', false, t.signal), undefined)
    const fresh = await reader.prompt(id, 'root', false, t.signal)
    assert.equal(fresh.chat.turns.at(-1).answer, 'new')
    assert.doesNotMatch(JSON.stringify(frames), /private-|second|first/)
    stdout.once('data', () => writer.edit('/delete', { id, confirm: true }))
    assert.equal(await reader.prompt(id, 'root', false, t.signal), undefined)
    await assert.rejects(reader.prompt(id, 'root', true, t.signal), { code: 'ENOENT' })
    const archived = chats.begin({ model: 'm', question: 'q' }).finish('old\ud800')
    assert.equal(await reader.prompt(archived.id, 'root', true, t.signal), undefined)
    assert.equal(chats.edit('/read', archived).turns[0].answer, 'old\ud800')
  } finally {
    writer.close()
  }
})
