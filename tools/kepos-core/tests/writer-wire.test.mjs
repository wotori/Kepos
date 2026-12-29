// Real writer process. Model input never has access to this command stream.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, statSync, rmSync, renameSync, copyFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { history } from '../../qwen-runner/history.mjs'
import { createHistoryWriter } from '../../qwen-runner/kepos/core-writer.mjs'
import { failure } from '../../qwen-runner/kepos/http.mjs'

test('HTTP reports storage outcomes on ordinary history changes without exposing diagnostics', () => {
  for (const code of ['storage', 'outcome_unknown', 'other']) {
    let result
    const response = {
      writeHead: (status) => assert.equal(status, 400),
      end: (data) => (result = JSON.parse(data)),
    }
    failure(response, Object.assign(Error('private'), { code }))
    if (code === 'other') assert.deepEqual(result, {})
    else {
      assert.equal(result.code, code)
      assert.doesNotMatch(result.error, /private/)
      assert.match(result.error, code === 'storage' ? /записать/ : /перед повтором/)
    }
  }
})

const binary = fileURLToPath(new URL('../target/release/kepos-writer', import.meta.url))
const line = (seq, command) => JSON.stringify({ v: 1, seq, command }) + '\n'
const handshake = line(1, { type: 'describe' })
const begin = line(2, { type: 'begin' })
const erase = (id) => ({ type: 'commit', change: { type: 'delete', id } })

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'kepos-writer-wire-'))
  const chats = history(cwd)
  const { id } = chats.begin({ model: 'fake', question: 'private-input' }).finish('answer')
  chats.close()
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const path = join(cwd, 'kepos.sqlite')
  const { dev, ino } = statSync(path, { bigint: true })
  const args = ['serve', String(dev), String(ino)]
  const options = { cwd, env: {}, timeout: 15000 }
  function run(input, argv = args) {
    const result = spawnSync(binary, argv, { ...options, input, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.doesNotMatch(result.stdout + result.stderr, /private-|kepos\.sqlite|answer/)
    return {
      status: result.status,
      states: result.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s).status),
    }
  }
  return { cwd, id, path, args, options, run }
}

test('the writer rejects unknown commands, missing locks, sequence gaps and raw SQL', (t) => {
  const { cwd, id, args, run } = fixture(t)
  for (const payload of [
    line(1, { type: 'begin' }),
    handshake + line(2, erase(id)),
    handshake + begin + line(3, { ...erase(id), path: 'private-path' }),
    handshake + begin + line(3, { type: 'begin' }),
    handshake + begin + line(3, { type: 'job', job: { type: 'remove', request: 'foo' } }),
    handshake + begin + line(4, erase(id)),
    handshake + begin + line(3, erase(id)).trimEnd(),
    handshake + begin + line(3, { type: 'exec', sql: 'DELETE FROM chats' }),
  ])
    assert.equal(run(payload).status, 1)
  assert.equal(run(undefined, [...args, 'private-path']).status, 1)
  const chats = history(cwd)
  try {
    assert.equal(chats.list()[0].id, id)
  } finally {
    chats.close()
  }
})

test('incomplete row sets and fake receipts roll back metadata and remain retryable', (t) => {
  const { cwd, id, run } = fixture(t)
  const empty = { length: 0, changes: [] }
  const chat = {
    id,
    insert: false,
    updated: 1,
    metadata: JSON.stringify({ id, title: 'Invalid' }),
    summary: JSON.stringify({ row: { id, questions: 3 } }),
    turns: {
      length: 3,
      changes: [[2, JSON.stringify({ id: 'extra', branch: 'root', question: 'extra', answer: 'extra' })]],
    },
    branches: empty,
    notes: empty,
    topics: empty,
  }
  const save = { type: 'commit', change: { type: 'save', chat } }
  const forged = {
    ...erase(id),
    receipt: { type: 'receipt', request: 'req', branch: 'root', id, turn: 'extra', stamp: 1 },
  }
  const payload =
    handshake +
    begin +
    line(3, save) +
    line(4, { type: 'begin' }) +
    line(5, forged) +
    line(6, { type: 'begin' }) +
    line(7, { type: 'rollback' })
  assert.deepEqual(run(payload), {
    status: 0,
    states: ['ready', 'locked', 'problem', 'locked', 'problem', 'locked', 'rolled_back'],
  })
  const chats = history(cwd)
  try {
    assert.equal(chats.edit('/read', { id }).title, undefined)
    assert.equal(chats.list()[0].questions, 1)
    assert.equal(chats.search('extra').length, 0)
    assert.equal(chats.tasks.recorded('req'), undefined)
  } finally {
    chats.close()
  }
})

test('a pinned writer refuses a replaced database, untrusted sidecar or unexpected schema', (t) => {
  const { path, run } = fixture(t)
  // Startup must fail before reading stdin. Writing to an already closed
  // pipe would test the scheduling of spawnSync rather than this preflight.
  renameSync(path, path + '.old')
  copyFileSync(path + '.old', path)
  assert.equal(run().status, 1)
  unlinkSync(path)
  renameSync(path + '.old', path)
  symlinkSync(path + '.missing', path + '-wal')
  assert.equal(run().status, 1)
  unlinkSync(path + '-wal')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA user_version=9')
    assert.equal(run().status, 1)
    assert.equal(db.prepare('SELECT count(*) n FROM chats').get().n, 1)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9)
  } finally {
    db.close()
  }
})

test('a lost commit reply is uncertain, only a new operation can reconnect', (t) => {
  const { cwd, id, args } = fixture(t)
  const writer = createHistoryWriter(cwd, { dev: args[1], ino: args[2] }, () => {})
  const read = (fn) => fn()
  let published = 0
  try {
    assert.throws(
      () =>
        writer.transaction(read, () => {
          published++
          // The private worker rejects the malformed frame and closes the pipe.
          writer.change({ type: 'delete', id, unexpected: 'private-input' })
        }),
      { code: 'outcome_unknown' },
    )
    writer.transaction(read, () => writer.change({ type: 'projects', rows: [{ id: 'p', name: 'New' }] }))
    assert.equal(published, 1)
    const observer = history(cwd)
    try {
      assert.equal(observer.sessions().projects[0].name, 'New')
      assert.equal(observer.list()[0].id, id)
    } finally {
      observer.close()
    }
  } finally {
    writer.stop()
  }
})

test('the writer reserves the lock before publication, releases it on death and never replays', async (t) => {
  const { path, args, options } = fixture(t)
  const db = new DatabaseSync(path)
  const child = spawn(binary, args, options)
  const closed = once(child, 'close')
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  try {
    child.stdin.write(handshake + begin)
    for (const state of ['ready', 'locked'])
      assert.equal(JSON.parse((await replies.next()).value).status, state)
    assert.throws(() => db.exec('BEGIN IMMEDIATE'), /locked/)
    assert.equal(db.prepare('SELECT count(*) n FROM chats').get().n, 1)
    child.kill('SIGKILL')
    await closed
    db.exec('BEGIN IMMEDIATE; ROLLBACK')
    assert.equal(db.prepare('SELECT count(*) n FROM chats').get().n, 1)
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
    await closed
    db.close()
  }
})

test('native edits recheck confirmed turn and note identities under the writer lock', (t) => {
  const { id, path, run } = fixture(t)
  const db = new DatabaseSync(path)
  try {
    const turn = db.prepare('SELECT id FROM turns WHERE chat=?').get(id).id
    const remove = { type: 'remove_turn', turn, confirm: true, last: true, notes: [] }
    function reject(operation) {
      const edit = { type: 'tree', branch: 'root', operation }
      const change = { type: 'edit', id, updated: 1, edit }
      assert.deepEqual(run(handshake + begin + line(3, { type: 'commit', change })).states, [
        'ready',
        'locked',
        'problem',
      ])
      assert.equal(db.prepare('SELECT id FROM turns WHERE chat=?').get(id).id, turn)
    }
    reject({ ...remove, turn: 'missing' })
    reject({ ...remove, last: false })
    reject({ ...remove, confirm: false })
    reject({ ...remove, notes: ['unseen'] })
    reject({ type: 'remove_note', note: 'missing', confirm: true })
    db.prepare("UPDATE chats SET metadata=json_set(metadata,'$.id','other') WHERE id=?").run(id)
    reject(remove)
  } finally {
    db.close()
  }
})

test('native ideas reject fabricated anchors, stale sources and overwriting a cached empty result', (t) => {
  const { cwd, id, run } = fixture(t)
  const chats = history(cwd)
  t.after(() => chats.close())
  const turn = chats.graph(id).turns[0].id
  const apply = (source, raw) => {
    const edit = { type: 'ideas', turn, source, raw }
    const change = { type: 'edit', id, updated: Date.now(), edit }
    return run(handshake + begin + line(3, { type: 'commit', change })).states.at(-1)
  }
  assert.equal(apply('stale', '[]'), 'problem')
  assert.equal(apply('answer', '[{"text":"private-text","quote":"made up","start":0}]'), 'problem')
  assert.equal(apply('answer', '[]'), 'committed')
  assert.equal(apply('answer', '[{"text":"private-text","quote":"answer"}]'), 'problem')
  assert.deepEqual(chats.ideaRequest({ id, turn }), { ideas: [] })
})

test('native imports validate the file again under lock and never overwrite an existing chat', (t) => {
  const { cwd, id, run } = fixture(t)
  const chats = history(cwd)
  t.after(() => chats.close())
  const doc = chats.exportTree(id)
  const submit = (data, key) => {
    const ids = { id: key, turns: ['added-turn'], branches: [] }
    const change = { type: 'import', data: JSON.stringify(data), ids, updated: Date.now() }
    return run(handshake + begin + line(3, { type: 'commit', change })).states.at(-1)
  }
  assert.equal(submit({ ...doc, notes: [] }, 'added'), 'problem')
  assert.equal(submit({ ...doc, turns: [{ ...doc.turns[0], branch: 'unknown' }] }, 'added'), 'problem')
  assert.equal(submit({ ...doc, title: 'replacement' }, id), 'problem')
  assert.deepEqual(chats.exportTree(id), doc)
  assert.equal(chats.list().length, 1)
  assert.equal(submit(doc, 'added'), 'committed')
  assert.deepEqual(chats.exportTree('added'), doc)
  assert.equal(chats.search('private').length, 2)
})
