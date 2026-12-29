// Exercise the real read-only worker without the Node adapter's input checks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { history } from '../../qwen-runner/history.mjs'

const binary = fileURLToPath(new URL('../target/release/kepos-store', import.meta.url))
const line = (frame) => JSON.stringify(frame) + '\n'
const open = (seq, event) => ({ v: 2, seq, channel: seq, op: 'open', event })
const query = (seq, query) => open(seq, { type: 'history', query })
const index = (seq = 1) => query(seq, { type: 'index' })

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'kepos-private-store-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const chats = history(cwd)
  const { id } = chats.begin({ question: 'private-question', model: 'test' }).finish('private-answer')
  chats.close()
  const path = join(cwd, 'kepos.sqlite')
  const { dev, ino } = statSync(path, { bigint: true })
  const args = ['serve', String(dev), String(ino)]
  const options = { cwd, env: {}, timeout: 5000 }
  function run(input, argv = args) {
    const result = spawnSync(binary, argv, { ...options, input, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.doesNotMatch(result.stderr, /private-|kepos\.sqlite/)
    return result
  }
  function reject(input, argv) {
    const output = run(input, argv)
    assert.equal(output.status, 1)
    assert.equal(output.stdout, '')
  }
  return { path, id, args, options, run, reject }
}

test('only v2 one-shot history channels can return data and malformed frames stop the worker', (t) => {
  const { path, id, args, options, run, reject } = fixture(t)
  const bytes = readFileSync(path)
  const files = readdirSync(options.cwd)
  const load = { type: 'load', id, branch: 'root' }
  const request = query(1, load)
  for (const invalid of [
    '{private-input}\n',
    line(request).trimEnd(),
    line({ ...request, v: 1 }),
    line(query(2, load)),
    line({ ...request, path }),
    line(open(1, { type: 'ping' })),
    line(query(1, { ...load, path })),
    line(query(1, { type: 'index', sql: 'private-query' })),
    line(query(1, { type: 'save', id })),
    line(query(1, { type: 'load', id: 'a'.repeat(256 * 1024) })),
  ])
    reject(invalid)
  reject(undefined, [...args, path])
  const frames = [
    open(1, { type: 'describe' }),
    { ...query(2, load), channel: 1, op: 'call' },
    { ...query(3, load), channel: 1 },
    query(4, load),
    { v: 2, seq: 5, channel: 4, op: 'close' },
  ]
  const reply = run(frames.map(line).join(''))
  assert.equal(reply.status, 0)
  const replies = reply.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(replies[0].event, { type: 'history_ready', schema: 1 })
  for (const seq of [2, 3]) assert.deepEqual(replies[seq - 1], { v: 2, seq, channel: 1, op: 'rejected' })
  assert.equal(replies[3].event.value.chat.turns[0].answer, 'private-answer')
  assert.deepEqual(replies[4], { v: 2, seq: 5, channel: 4, op: 'closed' })
  assert.deepEqual(readdirSync(options.cwd), files)
  assert.ok(readFileSync(path).equals(bytes))
})

test('wrong application or schema returns only a problem without upgrading the database', (t) => {
  const { path, run } = fixture(t)
  for (const pragma of ['user_version=2', 'user_version=1; PRAGMA application_id=0']) {
    const db = new DatabaseSync(path)
    db.exec('PRAGMA ' + pragma)
    db.close()
    const bytes = readFileSync(path)
    const result = run(line(index()))
    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).event, { type: 'problem', code: 'invalid' })
    assert.ok(readFileSync(path).equals(bytes))
  }
})

test('a symlink to the pinned file, hard links and linked sidecars are refused at startup', (t) => {
  const { path, reject } = fixture(t)
  const alias = path + '.private-backup'
  renameSync(path, alias)
  reject()
  for (const link of [symlinkSync, linkSync]) {
    link(alias, path)
    reject()
    unlinkSync(path)
  }
  renameSync(alias, path)
  writeFileSync(alias, 'private-sentinel')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    symlinkSync(alias, path + suffix)
    reject()
    unlinkSync(path + suffix)
  }
  assert.equal(readFileSync(alias, 'utf8'), 'private-sentinel')
})

test('a live worker rechecks sidecars and inode even when the replacement has identical bytes', async (t) => {
  const { path, args, options, reject } = fixture(t)
  const child = spawn(binary, args, options)
  const closed = once(child, 'close')
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function read(seq) {
    child.stdin.write(line(index(seq)))
    return JSON.parse((await replies.next()).value).event
  }
  const problem = { type: 'problem', code: 'unavailable' }
  try {
    assert.equal((await read(1)).type, 'snapshot')
    symlinkSync(path + '.absent', path + '-wal')
    assert.deepEqual(await read(2), problem)
    unlinkSync(path + '-wal')
    assert.equal((await read(3)).type, 'snapshot')
    renameSync(path, path + '.old')
    copyFileSync(path + '.old', path)
    assert.deepEqual(await read(4), problem)
    reject()
  } finally {
    child.stdin.end()
    await closed
  }
})

test('private reader emits a selected path and bounded graph and naming inputs directly', (t) => {
  const { id, options, run } = fixture(t)
  const chats = history(options.cwd)
  const at = chats.graph(id).turns[0].id
  const { branch } = chats.edit('/branch', {
    id,
    at,
    side: 'answer',
    start: 0,
    quote: 'private',
    question: 'Other topic',
  })
  const sibling = chats.begin({ id, model: 'fake', question: 'sibling-question' }).finish('sibling-reply')
  chats.edit('/note', {
    id,
    at: sibling.turn,
    side: 'answer',
    quote: 'sibling',
    start: 0,
    text: 'hidden-note',
  })
  const { turn } = chats
    .begin({ id, branch, model: 'fake', question: 'child-question' })
    .finish('x'.repeat(500) + 'hidden-tail')
  chats.close()
  const read = (command) => {
    const reply = run(line(query(1, command)))
    assert.equal(reply.status, 0)
    return JSON.parse(reply.stdout).event.value
  }
  const view = read({ type: 'view', id, branch })
  assert.equal(view.type, 'view')
  assert.deepEqual(
    view.chat.turns.map((t) => t.id),
    [at, turn],
  )
  assert.deepEqual(
    view.owners.map((t) => t.id),
    [at, sibling.turn, turn],
  )
  assert.doesNotMatch(JSON.stringify(view), /sibling-question|sibling-reply|hidden-note/)
  const compact = read({ type: 'graph', id, detailed: false })
  assert.equal(compact.graph.turns[1].notes, 1)
  assert.equal(compact.graph.turns[2].preview, 'x'.repeat(320) + '…')
  assert.doesNotMatch(JSON.stringify(compact), /hidden-note|hidden-tail|private-provider|ideas/)
  const detail = read({ type: 'graph', id, detailed: true })
  assert.equal(detail.graph.turns[1].ideas[0].text, 'hidden-note')
  assert.doesNotMatch(JSON.stringify(detail), /hidden-tail/)
  const title = read({ type: 'title', id, branch, turn })
  assert.equal(title.request.answer, 'x'.repeat(420))
  assert.doesNotMatch(JSON.stringify(title), /hidden-|sibling-|private-provider|private-question/)
})
