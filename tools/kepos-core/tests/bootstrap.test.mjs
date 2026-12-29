// Real files and both SQLite builds, never a user's profile.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { history } from '../../qwen-runner/history.mjs'

const id = 'a'.repeat(36),
  other = 'b'.repeat(36)
const projects = [{ id: 'electronics', name: 'Электроника · 电子' }]
const source = {
  id,
  project: projects[0].id,
  extra: { future: [1.25, null, '\ud800'], 'a.b': '中文' },
  turns: [
    { question: 'Датчик', answer: 'Связь Modbus', private: 'extension', ideas: [] },
    { question: 'Ветка', answer: '分支', branch: 'b' },
  ],
  branches: [
    { id: 'b', parent: 'root', at: 't0', side: 'answer', start: 6, quote: 'Modbus', title: 'Отвод' },
  ],
  notes: [{ id: 'n', at: 't0', side: 'answer', start: 6, quote: 'Modbus', text: '秘密', insight: true }],
  topics: [{ title: 'Тема', turns: ['t0', 't1'], tags: ['RS-485'] }],
}

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-import-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function put(name, value) {
    const file = join(dir, name)
    writeFileSync(file, JSON.stringify(value))
    utimesSync(file, 1600000000, 1600000000)
  }
  put('projects', projects)
  put(id + '.json', source)
  put(other + '.json', { id: other, createdAt: 123, turns: [{ question: '其他', answer: '💡' }], topics: [] })
  return { dir, db: join(dir, 'kepos.sqlite'), marker: join(dir, 'kepos.sqlite.migrated') }
}

function inspect(file, fn) {
  const db = new DatabaseSync(file)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function snapshot(file) {
  return inspect(file, (db) => {
    const schema = db
      .prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'messages_%' ORDER BY name")
      .all()
      .map(({ name, sql }) => [name, sql?.replace(/\s+/g, ' ')])
    const rows = [
      'projects',
      'chats',
      'turns',
      'notes',
      'topics',
      'branches',
      'owner_jobs',
      'owner_receipts',
    ].map((table) =>
      db
        .prepare('SELECT * FROM ' + table + ' ORDER BY rowid')
        .all()
        .map((row) => {
          for (const key of ['data', 'metadata', 'summary']) if (row[key]) row[key] = JSON.parse(row[key])
          return row
        }),
    )
    db.exec("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    return { schema, rows }
  })
}

test('startup from the same legacy profile produces compatible schema, metadata, projections, rows and FTS', (t) => {
  function open(rust) {
    const { dir, db, marker } = folder(t)
    const client = history(dir, { rust })
    try {
      if (rust) assert.equal(client.readStamp().revision.split('/')[1], '0')
      assert.equal(statSync(marker).mode & 0o777, 0o600)
      assert.equal(statSync(db).mode & 0o777, 0o600)
      assert.equal(client.search('modb')[0].id, id)
      assert.equal(client.edit('/read', { id, branch: 'b' }).turns.length, 2)
      assert.deepEqual(client.sessions().projects, projects)
      assert.equal(readFileSync(join(dir, id + '.json'), 'utf8'), JSON.stringify(source))
      return snapshot(db)
    } finally {
      client.close()
    }
  }
  assert.deepEqual(open(true), open(false))
})

test('the bootstrap pipe accepts only manifest IDs and never echoes archive contents', (t) => {
  const { dir, db, marker } = folder(t)
  writeFileSync(db, '')
  const { dev, ino } = statSync(db, { bigint: true })
  const binary = fileURLToPath(new URL('../target/release/kepos-writer', import.meta.url))
  const run = (requested) => {
    const commands = [{ type: 'inspect' }, { type: 'decode', id: null }, { type: 'decode', id: requested }]
    const result = spawnSync(binary, ['bootstrap', String(dev), String(ino)], {
      cwd: dir,
      input: commands.map((command, i) => JSON.stringify({ v: 1, seq: i + 1, command }) + '\n').join(''),
      encoding: 'utf8',
      env: {},
      timeout: 10000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0)
    assert.doesNotMatch(result.stdout + result.stderr, /秘密|Датчик|电子|其他|\.json|\.\.\//)
    assert.equal(existsSync(marker), false)
    const replies = result.stdout
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
    assert.deepEqual(replies[1], { v: 1, seq: 2, status: 'decoded', value: 0 })
    return replies[2]
  }
  assert.deepEqual(run(other), { v: 1, seq: 3, status: 'decoded', value: 0 })
  assert.deepEqual(run(id), { v: 1, seq: 3, status: 'decoded', value: 1 })
  for (const bad of ['../' + other, 'projects', 'c'.repeat(36)]) {
    assert.deepEqual(run(bad), { v: 1, seq: 3, status: 'problem', value: 0 })
  }
})

test('Rust accepts large multilingual archives, null defaults and unknown fields like the standard client', (t) => {
  function open(rust) {
    const { dir, db } = folder(t)
    const file = join(dir, id + '.json')
    const chat = {
      ...source,
      extra: { custom: '扩展' },
      createdAt: 9e15,
      branches: null,
      notes: null,
      turns: [{ id: null, branch: null, question: 'Как по-китайски «сад»?', answer: '花园 '.repeat(320000) }],
      topics: [],
    }
    writeFileSync(file, JSON.stringify(chat))
    assert.ok(statSync(file).size > 2 * 1024 * 1024)
    utimesSync(file, 1600000000, 1600000000.4567)
    history(dir, { rust }).close()
    return snapshot(db)
  }
  assert.deepEqual(open(true), open(false))
})

test('no catalog fields can be silently dropped on first launch', (t) => {
  for (const rust of [false, true]) {
    const { dir, marker } = folder(t)
    for (const entry of [
      { ...projects[0], future: true },
      { id: 'a', name: '\ufeff ' },
      { id: 'a', name: '💡'.repeat(41) },
    ]) {
      writeFileSync(join(dir, 'projects'), JSON.stringify([entry]))
      assert.throws(() => history(dir, { rust }))
      assert.equal(existsSync(marker), false)
    }
  }
})

test('an extension matching a decoder marker stays opaque after migration and reopening', (t) => {
  const { dir, db } = folder(t)
  const extra = { '$serde_json::private::RawValue': '{"replaced":true}' }
  writeFileSync(join(dir, id + '.json'), JSON.stringify({ ...source, extra }))
  for (const rust of [true, false, true]) {
    history(dir, { rust }).close()
    const row = inspect(db, (sql) => sql.prepare('SELECT metadata FROM chats WHERE id=?').get(id))
    assert.deepEqual(JSON.parse(row.metadata).extra, extra)
  }
})

test('a late bad or linked source aborts all DDL and imports, retry does not resurrect deletions', (t) => {
  const { dir, db, marker } = folder(t)
  const bad = join(dir, other + '.json')
  const open = () => history(dir, { rust: true })
  const verify = () => {
    assert.throws(open, /перенести/)
    assert.equal(existsSync(marker), false)
    inspect(db, (sql) => {
      assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 0)
      assert.equal(sql.prepare('SELECT count(*) n FROM sqlite_schema').get().n, 0)
    })
  }
  writeFileSync(bad, '{')
  verify()
  unlinkSync(bad)
  symlinkSync(join(dir, id + '.json'), bad)
  verify()
  unlinkSync(bad)
  const first = open()
  try {
    first.edit('/delete', { id, confirm: true })
  } finally {
    first.close()
  }
  unlinkSync(marker)
  const second = open()
  try {
    assert.equal(existsSync(marker), true)
    assert.deepEqual(second.list(), [])
  } finally {
    second.close()
  }
  writeFileSync(db, '')
  assert.throws(open, /Восстановите/)
  assert.equal(statSync(db).size, 0)
})

test('backfill refreshes only missing projections and task tables without reparsing archived JSON', (t) => {
  const { dir, db } = folder(t)
  history(dir).close()
  const original = snapshot(db)
  inspect(db, (sql) =>
    sql.exec(
      "DROP TRIGGER drop_owner_state; DROP TABLE owner_jobs; DROP TABLE owner_receipts; UPDATE chats SET summary=json_remove(summary,'$.directions') WHERE id='" +
        id +
        "'",
    ),
  )
  writeFileSync(join(dir, id + '.json'), 'not JSON')
  const upgraded = history(dir, { rust: true })
  try {
    assert.deepEqual(upgraded.tasks.list(), [])
    assert.equal(upgraded.readStamp().revision.split('/')[1], '0')
    assert.deepEqual(snapshot(db), original)
  } finally {
    upgraded.close()
  }
})

test('foreign DBs and future versions are rejected without creating any Kepos state', (t) => {
  for (const ddl of ['CREATE TABLE unrelated(a)', 'PRAGMA application_id=1', 'PRAGMA user_version=9']) {
    const { dir, db, marker } = folder(t)
    inspect(db, (sql) => sql.exec(ddl))
    const bytes = readFileSync(db)
    assert.throws(() => history(dir, { rust: true }), /Неизвестная версия/)
    assert.deepEqual(readFileSync(db), bytes)
    assert.equal(existsSync(marker), false)
  }
})

test('bootstrap cannot commit a partial manifest, accept a runtime command or survive truncated input', (t) => {
  const { dir, db, marker } = folder(t)
  writeFileSync(db, '')
  const { dev, ino } = statSync(db, { bigint: true })
  const binary = fileURLToPath(new URL('../target/release/kepos-writer', import.meta.url))
  const frame = (seq, command) => JSON.stringify({ v: 1, seq, command }) + '\n'
  const start =
    frame(1, { type: 'inspect' }) + frame(2, { type: 'apply', step: { type: 'projects', rows: projects } })
  for (const [suffix, code, states] of [
    ['', 0, ['profile', 'applied']],
    [frame(3, { type: 'finish' }), 0, ['profile', 'applied', 'problem']],
    [frame(3, { type: 'begin' }), 1, ['profile', 'applied']],
    [
      frame(3, {
        type: 'apply',
        step: { type: 'document', data: 'private', updated: 1, summary: 'private' },
      }).trim(),
      1,
      ['profile', 'applied'],
    ],
  ]) {
    const result = spawnSync(binary, ['bootstrap', String(dev), String(ino)], {
      cwd: dir,
      input: start + suffix,
      encoding: 'utf8',
      timeout: 10000,
      env: {},
    })
    assert.ifError(result.error)
    assert.equal(result.status, code)
    assert.deepEqual(
      result.stdout
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s).status),
      states,
    )
    assert.doesNotMatch(result.stdout + result.stderr, /private|电子|sqlite/i)
    assert.equal(existsSync(marker), false)
    inspect(db, (sql) => assert.equal(sql.prepare('SELECT count(*) n FROM sqlite_schema').get().n, 0))
  }
})

test('two Rust launchers racing a first import see the same committed library', async (t) => {
  const { dir, db } = folder(t)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const module = new URL('../../qwen-runner/history.mjs', import.meta.url)
  const script = `
    import { history } from ${JSON.stringify(module.href)}
    const h = history(process.cwd(),{rust:true})
    try { console.log(JSON.stringify(h.list().map(c=>c.id).sort())) }
    finally { h.close() }
  `
  const clients = await Promise.allSettled(
    [0, 1].map(() =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir,
        timeout: 20000,
        env: {},
      }),
    ),
  )
  for (const result of clients) {
    if (result.status === 'rejected') throw result.reason
    assert.deepEqual(JSON.parse(result.value.stdout), [id, other])
  }
  assert.equal(snapshot(db).rows[1].length, 2)
})

test('interrupted SQLite writer leaves a recoverable journal for the next Rust startup', (t) => {
  const { dir, db } = folder(t)
  history(dir).close()
  const original = snapshot(db)
  const script = `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync("kepos.sqlite")
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA cache_size=2; BEGIN IMMEDIATE; DELETE FROM chats; CREATE TABLE interrupted(data BLOB); INSERT INTO interrupted VALUES(zeroblob(524288))")
    process.kill(process.pid,'SIGKILL')
  `
  const interrupted = spawnSync(process.execPath, ['-e', script], { cwd: dir, env: {}, timeout: 10000 })
  assert.ifError(interrupted.error)
  assert.equal(interrupted.signal, 'SIGKILL')
  assert.ok(statSync(db + '-journal').size > 512)
  const h = history(dir, { rust: true })
  try {
    assert.equal(h.list().length, 2)
    assert.deepEqual(snapshot(db), original)
  } finally {
    h.close()
  }
})
