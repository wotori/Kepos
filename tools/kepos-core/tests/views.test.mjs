import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { history } from '../../qwen-runner/history.mjs'
import { createHistoryReader } from '../../qwen-runner/kepos/core-store.mjs'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { titleMessages } from '../../qwen-runner/titles.mjs'

const model = 'ollama:local'
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-views-'))
  const chats = history(dir, { rust: true })
  const other = history(dir)
  const db = new DatabaseSync(join(dir, 'kepos.sqlite'))
  const forbid = () => assert.fail('unexpected full read in Node')
  const reader = createHistoryReader(dir, { ...chats, graph: forbid, edit: forbid, titleRequest: forbid })
  t.after(() => {
    reader.stop()
    other.close()
    chats.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { chats, other, reader, db }
}

test('the first local turn alone can set a title, including inherited forks and manual naming races', async (t) => {
  const { chats, other, reader, db } = fixture(t)
  const root = chats
    .begin({ model, question: 'x'.repeat(899) + '🌱private' })
    .finish('a'.repeat(419) + '🌱private')
  const { id, turn } = root
  const job = await reader.title({ ...root, model: 'fake', raw: 'fake', branch: 'root' }, t.signal)
  assert.equal(job.model, model)
  assert.deepEqual(titleMessages(job), titleMessages(other.titleRequest(root)))
  assert.equal(job.question.length, 899)
  assert.equal(job.answer.length, 419)
  const frames = []
  const send = Worker.prototype.postMessage
  t.mock.method(Worker.prototype, 'postMessage', function (message, ...args) {
    if (message?.line) {
      const { command } = JSON.parse(message.line)
      if (command.change?.edit?.type === 'auto_title') frames.push(command.change)
    }
    return send.call(this, message, ...args)
  })
  const anchor = { id, at: turn, side: 'answer', start: 0, quote: 'a' }
  other.edit('/note', { ...anchor, text: 'private-note' })
  job.question = 'replacement'
  assert.equal(job.apply(' «аналоги Modbus» '), 'Аналоги Modbus')
  assert.equal(frames[0].edit.request.question, 'x'.repeat(899))
  assert.doesNotMatch(JSON.stringify(frames), /private/)
  assert.equal(other.list()[0].label, 'Аналоги Modbus')
  assert.equal((await reader.read({ id })).notes.length, 1)
  assert.equal(await reader.title(root), undefined)
  assert.equal(job.apply('Повторная попытка'), undefined)
  const fork = () => other.edit('/branch', { ...anchor, question: 'Как устроен Modbus?' }).branch
  const add = (branch) => ({
    ...chats.begin({ id, branch, model, question: 'Протоколы' }).finish('CANopen'),
    branch,
  })
  const branch = fork()
  assert.equal(await reader.title({ ...root, branch }), undefined)
  const child = add(branch)
  const pending = await reader.title(child)
  assert.equal(pending.quote, 'a')
  assert.equal(pending.answer, 'CANopen')
  other.edit('/rename', { id, branch, title: 'Моя метка' })
  assert.equal(pending.apply('Другое название'), undefined)
  assert.equal(other.list()[0].branches[0].title, 'Моя метка')
  const fresh = add(fork())
  const name = await reader.title(fresh)
  assert.throws(() => name.apply('**invalid title**'))
  assert.equal(name.apply('Другие протоколы'), 'Другие протоколы')
  assert.equal(other.list()[0].branches.at(-1).title, 'Другие протоколы')
  assert.equal(await reader.title(add(fresh.branch)), undefined)
  const changed = add(fork())
  const stale = await reader.title(changed)
  db.prepare("UPDATE turns SET data=json_set(data,'$.answer','new') WHERE id=?").run(changed.turn)
  assert.equal(stale.apply('Устаревший ответ'), undefined)
  const deleted = await reader.title(changed)
  other.edit('/delete-turn', { ...changed, confirm: true, last: false, notes: [] })
  assert.equal(deleted.apply('Удаленный вопрос'), undefined)
})

test('views and compact maps match the original host on Unicode boundaries and execution flags', async (t) => {
  const { other, reader, db } = fixture(t)
  const { id, turn } = other.begin({ model, question: 'Start' }).finish('x'.repeat(319) + '🌱private-tail')
  const { branch } = other.edit('/branch', {
    id,
    at: turn,
    side: 'answer',
    quote: 'x',
    start: 0,
    question: 'Тема ветки',
  })
  other.begin({ id, model, question: 'Sibling' }).finish('Sibling answer')
  other.begin({ id, model, branch, question: 'Fork' }).finish('y'.repeat(320) + '🌿')
  const exec = db.prepare("UPDATE turns SET data=json_set(data,'$.execution',json(?)) WHERE id=?")
  for (const execution of [
    { mode: 'chat', outcome: 'completed' },
    { mode: 'chat', outcome: 'completed', check: null },
    { mode: 'agent', outcome: 'failed' },
    { mode: 'agent', outcome: 'needs_input', operation: 'list' },
    { mode: 'agent', outcome: 'completed', operation: 'create', check: 'unavailable' },
    { mode: 'agent', outcome: 'completed', operation: 'run', check: 'skipped' },
    { mode: 'agent', outcome: 'failed', operation: 'edit', check: 'failed', file: 'private-file' },
  ]) {
    exec.run(JSON.stringify(execution), turn)
    const result = await reader.read({ id, branch })
    assert.deepEqual(result, other.edit('/read', { id, branch }))
    assert.doesNotMatch(JSON.stringify(result), /Sibling|private-file/)
    for (const detailed of [true, false]) {
      const graph = await reader.graph(id, detailed)
      assert.deepEqual(graph, JSON.parse(JSON.stringify(other.graph(id, detailed))))
      assert.doesNotMatch(JSON.stringify(graph), /private-/)
      assert.ok(graph.turns.every((t) => t.preview.isWellFormed()))
    }
  }
})

test('local HTTP owner requests the resident model only once and returns the committed Rust title', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-title-server-'))
  const calls = []
  const app = conversationServer(
    dir,
    async (id, messages, signal, emit, limit) => {
      calls.push({ id, messages, limit })
      emit(limit === 32 ? '  «протокол Modbus»  ' : 'Ответ')
    },
    '',
    { snapshot: async () => ({ rows: [{ id: model }] }) },
    undefined,
    undefined,
    null,
    dir,
    true,
    true,
  )
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
    rmSync(dir, { recursive: true, force: true })
  })
  const { origin, hash } = new URL(app.url())
  const post = (route, data) =>
    fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': hash.slice(1) },
      body: JSON.stringify(data),
    })
  const lines = await (await post('/send', { model, question: 'Что такое Modbus?' })).text()
  const turn = JSON.parse(lines.trim().split('\n').at(-1))
  assert.deepEqual(await (await post('/title', { ...turn, model: 'ollama:other' })).json(), {
    title: 'Протокол Modbus',
  })
  assert.deepEqual(await (await post('/title', turn)).json(), {})
  assert.equal(calls.length, 2)
  assert.equal(calls[1].id, model)
  assert.equal(calls[1].limit, 32)
  assert.equal((await (await post('/read', { id: turn.id })).json()).title, 'Протокол Modbus')
})
