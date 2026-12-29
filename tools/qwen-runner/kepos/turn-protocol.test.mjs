import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { conversationServer } from '../talk.mjs'
import { modelRuntime } from './runtime.mjs'
import { isExecution } from './turn-protocol.mjs'
import { defaultAgent } from './strategy-settings.mjs'

const agent = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 2 }
const create = 'Создай программу в ~/demo.py без запуска'
const job = (options = {}) => ({
  protocol: 1,
  requestId: randomUUID(),
  id: '',
  branch: 'root',
  question: create,
  model: 'llama',
  thinking: false,
  selection: agent,
  ...options,
})
const targetOf = ({ name, version }) => ({ name, version })

async function owner(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-turn-'))
  const calls = []
  const fake = {
    veto: false,
    async generate(model, messages, signal, emit, limit, meter, schema) {
      if (!schema) {
        calls.push('chat')
        meter.context?.({ estimated: true })
        meter.thinking?.('transient')
        meter.report({ seconds: 1 })
        emit('Обсуждение')
      } else if (schema.properties.tool) {
        calls.push('router')
        emit(
          JSON.stringify({
            tool: fake.veto ? 'chat' : schema.properties.tool.enum[1],
            ...(schema.properties.plan ? { plan: 'Подготовлю программу.' } : {}),
          }),
        )
      } else {
        calls.push('source')
        const { source } = JSON.parse(messages.at(-1).content)
        emit(JSON.stringify({ source: source ? 'print(43)' : 'print(42)' }))
      }
    },
  }
  const memory = { snapshot: async () => ({ rows: [] }) }
  const app = conversationServer(dir, fake.generate, '', memory, undefined, async () => [], null, dir)
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
    rmSync(dir, { recursive: true, force: true })
  })
  const { origin, hash } = new URL(app.url())
  const post = (path, data, token = hash.slice(1)) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': token },
      body: JSON.stringify(data),
    })
  const send = async (data, path = '/turn') => {
    const response = await post(path, data)
    assert.equal(response.status, 200)
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const result = events.at(-1)
    if (path === '/turn') {
      events.forEach((event, i) => {
        assert.equal(event.requestId, data.requestId)
        assert.equal(event.seq, i + 1)
      })
      assert.equal(events.filter((e) => e.type === 'error' || e.type === 'result').length, 1)
      assert.equal(result.type, 'result')
      assert.equal(result.branch, data.branch)
      assert.ok(isExecution(result.execution))
    }
    return { events, result }
  }
  return { calls, fake, post, send, path: join(dir, 'demo.py') }
}

test('invalid, unauthorized and ambiguous requests cannot reach generation or file operations', async (t) => {
  const { calls, post, path } = await owner(t)
  const target = { name: 'demo.py', version: 'a'.repeat(64) }
  assert.equal((await post('/turn', job(), 'invalid')).status, 403)
  for (const selection of [
    null,
    undefined,
    'chat',
    {},
    [],
    { mode: 'chat', target },
    { mode: 'chat', strategy: 'once' },
    { mode: 'agent' },
    { ...agent, strategy: 'chat' },
    { ...agent, checkSeconds: 4 },
    { ...agent, editProfile: 'precise-v1' },
    { ...agent, strategy: 'repair', editProfile: 'other' },
    { ...agent, strategy: 'repair', editProfile: { prompt: 'unsafe' } },
    { ...agent, draftProfile: 'precise-v1' },
    { ...agent, draftProfile: { prompt: 'unsafe' } },
    { ...agent, draftProfile: 'compact-v1' }, // Non-Rust host
    { ...agent, maxRepairs: 0 },
    { ...agent, target: { ...target, version: null } },
    { ...agent, target: { ...target, command: 'ls' } },
    { ...agent, tool: 'create' },
  ])
    assert.equal((await post('/turn', job({ selection }))).status, 400)
  for (const patch of [
    { requestId: 'uuid' },
    { protocol: 2 },
    { branch: 'fork' },
    { id: 'bad' },
    { thinking: 'true' },
    { replyLength: { mode: 'auto', tokens: -1 } },
    { power: 'bad' },
    { model: '' },
    { question: ' ' },
    { allowMultiple: 1 },
    { file: target },
    { agent: defaultAgent },
    { execution: { mode: 'agent' } },
    { command: 'ls' },
  ])
    assert.equal((await post('/turn', job(patch))).status, 400)
  const legacy = { model: 'llama', question: create }
  assert.equal((await post('/send', job())).status, 400)
  assert.equal((await post('/temporary', job({ turns: [] }))).status, 403)
  for (const patch of [
    { agent: defaultAgent },
    { agent: { ...defaultAgent, strategy: 'once' } },
    { activeFile: target },
    { agent: { ...defaultAgent, strategy: 'chat' }, file: target },
  ])
    assert.equal((await post('/send', { ...legacy, ...patch })).status, 400)
  assert.deepEqual(calls, [])
  assert.equal(existsSync(path), false)
  assert.deepEqual((await (await post('/sessions', {})).json()).chats, [])
})

test('same request in chat, legacy text, manual review and agent has distinct effects', async (t) => {
  const { calls, post, send, path } = await owner(t)
  const chat = job({ selection: { mode: 'chat' }, thinking: true })
  const { events, result } = await send(chat)
  assert.deepEqual(
    events.map((e) => e.type),
    ['context', 'thinking', 'meter', 'delta', 'result'],
  )
  assert.deepEqual(result.execution, { mode: 'chat', outcome: 'completed' })
  const { id, branch } = result
  const legacy = { id, branch, question: create, model: 'llama' }
  for (const extra of [{}, { agent: { ...defaultAgent, strategy: 'chat' } }]) {
    const response = await send({ ...legacy, ...extra }, '/send')
    assert.deepEqual(response.events.at(-2), { text: 'Обсуждение' })
    assert.equal(response.result.activeFile, undefined)
  }
  const file = { name: '~/demo.py', version: null }
  const reviewed = await send({ ...legacy, file }, '/send')
  assert.equal(reviewed.result.file.name, file.name)
  assert.equal(existsSync(path), false)
  assert.deepEqual(calls, ['chat', 'chat', 'chat', 'chat'])
  const request = job({ id, thinking: true })
  const run = await send(request)
  assert.deepEqual(calls.slice(4), ['router', 'source'])
  assert.deepEqual(run.result.execution, {
    mode: 'agent',
    operation: 'create',
    outcome: 'completed',
    check: 'skipped',
  })
  assert.equal(run.result.activeFile.name, file.name)
  assert.equal(readFileSync(path, 'utf8'), 'print(42)')
  assert.doesNotMatch(JSON.stringify(run.events), /print\(42\)/)
  assert.ok(run.events.some((e) => e.type === 'plan'))
  assert.ok(run.events.some((e) => e.type === 'characters'))
  const view = await (await post('/read', { id, branch })).json()
  assert.deepEqual(view.turns.at(-1).execution, run.result.execution)
  assert.doesNotMatch(JSON.stringify(view), /transient|print\(42\)|activeFile/)
  const replay = await send({ ...request, selection: { ...agent } })
  assert.deepEqual(
    replay.events.map((e) => e.type),
    ['delta', 'result'],
  )
  assert.deepEqual({ ...replay.result, seq: run.result.seq }, run.result)
  assert.equal((await post('/turn', { ...request, question: 'Другая задача' })).status, 409)
  assert.equal((await post('/turn', chat)).status, 409)
  assert.equal((await post('/delete', { id, branch, confirm: true })).status, 200)
  assert.equal((await post('/turn', request)).status, 409)
  assert.equal(readFileSync(path, 'utf8'), 'print(42)')
  assert.equal(calls.length, 6)
})

test('foreground agent answers questions and respects a tool veto without writing', async (t) => {
  const { fake, calls, send, path } = await owner(t)
  fake.veto = true
  for (const question of ['Как написать программу?', create]) {
    const { result } = await send(job({ question }))
    assert.deepEqual(result.execution, { mode: 'agent', operation: 'answer', outcome: 'completed' })
    assert.equal(result.activeFile, undefined)
  }
  assert.deepEqual(calls, ['chat', 'router', 'chat'])
  assert.equal(existsSync(path), false)
})

test('managed targets cannot cross branches or outlive the originating turn, even after edits', async (t) => {
  const { send, post, calls, path } = await owner(t)
  const { result: first } = await send(job())
  const { id, branch, turn } = first
  const edit = (file, options = {}) =>
    job({
      id,
      question: 'Исправь программу без запуска',
      selection: { ...agent, target: targetOf(file) },
      ...options,
    })
  const { result: second } = await send(edit(first.activeFile))
  assert.equal(second.execution.outcome, 'completed')
  assert.equal(readFileSync(path, 'utf8'), 'print(43)')
  const fork = await (
    await post('/branch', { id, branch, at: second.turn, quote: 'Исправь', side: 'question', start: 0 })
  ).json()
  assert.notEqual(fork.branch, branch)
  for (const data of [
    edit(first.activeFile),
    edit(second.activeFile, { branch: fork.branch }),
    edit(second.activeFile, { question: 'Исправь ~/other.py без запуска' }),
  ])
    assert.equal((await send(data)).result.execution.outcome, 'needs_input')
  const resume = async () =>
    (await (await post('/read', { id, branch, fileTurn: second.turn })).json()).activeFile
  assert.deepEqual(await resume(), second.activeFile)
  assert.equal(
    (await post('/delete-turn', { id, branch, turn, notes: [], last: false, confirm: true })).status,
    200,
  )
  assert.equal(await resume(), undefined)
  assert.equal((await send(edit(second.activeFile))).result.execution.outcome, 'needs_input')
  assert.equal(calls.filter((s) => s === 'source').length, 2)
  assert.equal(readFileSync(path, 'utf8'), 'print(43)')
})

test('changing a file on disk during a queued turn blocks generation and keeps the external version', async (t) => {
  const { send, post, calls, path } = await owner(t)
  const { result: first } = await send(job())
  writeFileSync(path, 'print(99)')
  const view = await (
    await post('/read', { id: first.id, branch: first.branch, fileTurn: first.turn })
  ).json()
  assert.equal(view.activeFile, undefined)
  const { result } = await send(
    job({
      id: first.id,
      question: 'Исправь программу без запуска',
      selection: { ...agent, target: targetOf(first.activeFile) },
    }),
  )
  assert.equal(result.execution.outcome, 'needs_input')
  assert.equal(result.activeFile, undefined)
  assert.equal(calls.filter((s) => s === 'source').length, 1)
  assert.equal(readFileSync(path, 'utf8'), 'print(99)')
})

test('chat receives no filesystem capability, even for an explicit action request', async () => {
  let accesses = 0,
    calls = 0
  const files = new Proxy(
    {},
    {
      get() {
        accesses++
        throw Error('forbidden')
      },
    },
  )
  const runtime = modelRuntime({
    files,
    chats: { begin: () => ({ messages: [], finish: () => ({ id: 'c', turn: 't' }) }) },
    generate: async (_model, _messages, _signal, emit, _limit, _meter, schema) => {
      calls++
      assert.equal(schema, undefined)
      emit('text')
    },
  })
  const controller = new AbortController()
  const send = (data, host = runtime) => host.foreground('/turn', data, controller.signal, () => () => {})
  assert.equal((await send(job({ selection: { mode: 'chat' } }))).streamed, true)
  assert.equal((await send(job(), modelRuntime({}))).status, 403)
  assert.equal(calls, 1)
  assert.equal(accesses, 0)
})

test('a concurrent duplicate and a retry after disconnect cannot start a second task', async () => {
  let begin, release
  const started = new Promise((resolve) => {
    begin = resolve
  })
  const held = new Promise((resolve) => {
    release = resolve
  })
  let calls = 0
  const runtime = modelRuntime({
    files: { action: () => assert.fail('cancelled') },
    chats: { begin: () => ({ messages: [], finish: () => assert.fail('cancelled') }) },
    generate: async (_model, _messages, _signal, emit) => {
      calls++
      begin()
      await held
      emit('{"tool":"create"}')
    },
  })
  const data = job()
  const controller = new AbortController()
  const run = (signal = new AbortController().signal) =>
    runtime.foreground('/turn', data, signal, () => () => {})
  const pending = run(controller.signal)
  await started
  assert.equal((await run()).status, 409)
  controller.abort()
  release()
  await pending
  assert.equal((await run()).status, 409)
  assert.equal(calls, 1)
  assert.equal(runtime.occupied(), false)
})

test('interrupted storage after publish is indeterminate and revokes the file receipt', async () => {
  const events = [],
    rights = []
  let publications = 0
  const files = {
    action: () => ({
      name: '~/demo.py',
      source: null,
      validate() {},
      commit() {
        publications++
        return { name: '~/demo.py', version: 'a'.repeat(64) }
      },
    }),
    bind: (target, turn) => rights.push({ target, turn }),
  }
  const chats = {
    begin: () => ({
      messages: [{ role: 'user', content: create }],
      finish(publish) {
        publish({ id: 'c', branch: 'root' })
        throw Error('private storage failure')
      },
    }),
  }
  const runtime = modelRuntime({
    chats,
    files,
    generate: async (_model, _messages, _signal, emit, _limit, _meter, schema) =>
      emit(JSON.stringify(schema.properties.tool ? { tool: 'create' } : { source: 'private program' })),
  })
  const request = job()
  const run = () =>
    runtime.foreground('/turn', request, new AbortController().signal, () => (event) => events.push(event))
  await run()
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).code, 'outcome_unknown')
  assert.equal(events.at(-1).seq, events.length)
  assert.equal(events.at(-1).requestId, request.requestId)
  assert.doesNotMatch(JSON.stringify(events), /private|activeFile|"result"/)
  assert.equal((await run()).status, 409)
  assert.equal(publications, 1)
  assert.deepEqual(rights, [{ target: { id: 'c', branch: 'root', name: '~/demo.py' }, turn: null }])
})
