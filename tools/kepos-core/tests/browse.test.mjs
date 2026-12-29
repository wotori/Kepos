// Real CLI bridge and SQLite. Every subprocess gets a private synthetic home.
// No PATH, model discovery, network, launcher or Node runtime for the reader.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { history } from '../../qwen-runner/history.mjs'
import { projectGraph } from '../../qwen-runner/kepos/core-graph.mjs'

const binary = fileURLToPath(new URL('../target/release/kepos-store', import.meta.url))
const tui = fileURLToPath(new URL('../../kepos-terminal', import.meta.url))
function fixture(t, empty = false) {
  const home = mkdtempSync(join(tmpdir(), 'kepos-book-'))
  const dir = join(home, 'Library/Application Support/QwenRunner/conversations')
  const db = join(dir, 'kepos.sqlite')
  const env = { HOME: home, PATH: '', PYTHONUTF8: '1' }
  t.after(() => rmSync(home, { force: true, recursive: true }))
  if (!empty) mkdirSync(dir, { recursive: true, mode: 0o700 })
  function read(...requests) {
    const input = requests.map((r) => JSON.stringify(r) + '\n').join('')
    const proc = spawnSync(binary, ['browse'], { env, input, encoding: 'utf8', timeout: 5000 })
    assert.equal(proc.status, 0, proc.stderr)
    return proc.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).body)
  }
  return { home, dir, db, env, read }
}
const message = (route, data = {}) => ({ route, data })
const sessions = message('/sessions')
const wire = (v) => JSON.parse(JSON.stringify(v))

test('native read API matches hosted branch, compact map, nested map, labels and search', async (t) => {
  const { dir, db, read, env } = fixture(t)
  const chats = history(dir, { rust: true })
  const project = chats.project({ action: 'create', name: 'Сети' }).project
  const { id, turn } = chats
    .begin({ model: 'test', project: project.id, question: 'Вопрос про RS-485' })
    .finish('Кабель')
  const anchor = { id, branch: 'root', at: turn, side: 'answer', start: 0, quote: 'Кабель' }
  const branch = chats.edit('/branch', anchor).branch
  chats.begin({ id, model: 'test', branch, question: '数据' }).finish('Ответ в ветке')
  chats.begin({ id, model: 'test', question: 'Другой вопрос' }).finish('private-sibling')
  chats.edit('/branch', { ...anchor, branch })
  chats.edit('/note', { ...anchor, insight: true, text: 'private-insight' })
  const view = { id, branch }
  const query = 'RS-485'
  const expected = wire([
    chats.sessions(),
    chats.edit('/read', view),
    { hits: chats.search(query) },
    await projectGraph(chats.graph(id, false)),
    await projectGraph(chats.graph(id, true)),
  ])
  chats.close()
  const before = readFileSync(db)
  const result = read(
    sessions,
    message('/read', view),
    message('/search', { query }),
    message('/graph', { id }),
    message('/graph', { id, withThoughts: true }),
  )
  assert.deepEqual(result, expected)
  assert.doesNotMatch(JSON.stringify(result[1]), /private-sibling|"owners":/)
  assert.doesNotMatch(JSON.stringify(result[3]), /private-insight/)
  assert.match(JSON.stringify(result[4]), /private-insight/)
  const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8',
  }).stdout.trim()
  const py = spawnSync(python, ['-B', tui, '--reader', '--check'], { env, encoding: 'utf8', timeout: 5000 })
  assert.equal(py.status, 0, py.stderr)
  assert.equal(py.stdout.trim(), 'Kepos · только чтение · бесед 1')
  assert.deepEqual(readFileSync(db), before)
})
test('untrusted requests cannot write, query private routes, change the path or supply SQL', (t) => {
  const { dir, db, read } = fixture(t)
  const chats = history(dir)
  const { id } = chats.begin({ model: 'fixture', question: 'search' }).finish('private-body')
  chats.close()
  const before = readFileSync(db)
  const denied = [
    ...['/delete', '/rename', '/note', '/jobs', '/catalog', '/send', '/live-chat', '/queue-chat'].map((r) =>
      message(r, { id }),
    ),
    message('/read', { id, path: db }),
    message('/sessions', { sql: 'SELECT 1' }),
    message('/search', { query: 'x'.repeat(201) }),
    message('/graph', { id, withThoughts: 1 }),
    message('/read', { id, branch: null }),
  ]
  const data = read(...denied, message('/read', { id, branch: 'gone' }), sessions)
  assert.deepEqual(
    data.slice(0, denied.length),
    denied.map(() => ({ status: 400 })),
  )
  assert.deepEqual(data.at(-2), { status: 409 })
  assert.equal(data.at(-1).chats[0].id, id)
  assert.deepEqual(readFileSync(db), before)
})
test('no startup creation, import or link traversal', (t) => {
  const { dir, db, home, read } = fixture(t, true)
  assert.deepEqual(read(sessions), [{ status: 503 }])
  assert.deepEqual(readdirSync(home), [])
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const chats = history(dir)
  chats.close()
  renameSync(db, db + '.old')
  symlinkSync(db + '.old', db)
  assert.deepEqual(read(sessions), [{ status: 503 }])
})
test('same process sees committed updates but refuses a replaced database', async (t) => {
  const { env, db, dir } = fixture(t)
  let chats = history(dir)
  const child = spawn(binary, ['browse'], { env })
  t.after(() => {
    child.kill()
    chats?.close()
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const list = async () => {
    child.stdin.write(JSON.stringify(sessions) + '\n')
    return JSON.parse((await lines.next()).value).body
  }
  assert.deepEqual((await list()).chats, [])
  const { id } = chats.begin({ question: 'first', model: 'test' }).finish('answer')
  assert.equal((await list()).chats[0].id, id)
  chats.edit('/delete', { id, confirm: true })
  assert.deepEqual((await list()).chats, [])
  chats.close()
  chats = null
  renameSync(db, db + '.old')
  copyFileSync(db + '.old', db)
  assert.deepEqual(await list(), { status: 503 })
  const done = once(child, 'close')
  child.stdin.end()
  assert.equal((await done)[0], 0)
})

test('native terminal edits reopen with both host engines and reject stale sends before model access', (t) => {
  const { dir, env } = fixture(t)
  const chats = history(dir)
  const { id, turn } = chats.begin({ model: 'fixture', question: 'Идея' }).finish('Точный ответ')
  chats.close()
  const host = fileURLToPath(new URL('../target/release/kepos-native', import.meta.url))
  const run = (...requests) => {
    const input = requests.map((r) => JSON.stringify(r) + '\n').join('')
    const proc = spawnSync(host, ['stdio'], { env, input, encoding: 'utf8', timeout: 5000 })
    assert.equal(proc.status, 0, proc.stderr)
    return proc.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).body)
  }
  const ref = { id, branch: 'root' }
  const source = { ...ref, at: turn, side: 'answer', start: 0, quote: 'Точный ответ' }
  const [project, note, child, stale, denied] = run(
    message('/projects', { action: 'create', name: 'Физика' }),
    message('/note', { ...source, marker: 'yellow', text: 'Точный ответ', insight: true }),
    message('/branch', { ...source, question: 'Почему?' }),
    message('/send', { ...ref, model: 'ollama:fixture', path: [], question: 'устарело' }),
    message('/delete', { ...ref, confirm: true }),
  )
  assert.equal(note.notes[0].insight, true)
  assert.ok(child.branch && child.branch !== 'root')
  assert.deepEqual(stale, { status: 409 })
  assert.deepEqual(denied, { status: 400 })
  const [, renamed] = run(
    message('/projects', { action: 'move', chat: id, id: project.project.id }),
    message('/rename', { id, branch: child.branch, title: 'Моя ветка' }),
  )
  for (const rust of [false, true]) {
    const opened = history(dir, { rust })
    try {
      assert.equal(opened.sessions().chats[0].project, project.project.id)
      const view = opened.edit('/read', { id, branch: child.branch })
      assert.deepEqual(wire(view), renamed)
      assert.equal(view.turns.length, 1)
    } finally {
      opened.close()
    }
  }
})
