import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ekzaServer } from './ekza.mjs'

const agent = {
  mode: 'agent',
  strategy: 'repair',
  maxRepairs: 1,
  checkSeconds: 1,
}
const turn = (question, options) => ({
  protocol: 1,
  id: '',
  branch: 'root',
  model: 'ollama:fixture',
  thinking: false,
  requestId: randomUUID(),
  selection: agent,
  question,
  ...options,
})
const create = 'Создай файл demo.py без запуска'

async function personal(t, branchAgent = true) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-branch-agent-'))
  const calls = []
  const gpu = {
    model: 'fixture',
    contextSize: 8192,
    structured: true,
    check: async () => {},
    loaded: async () => null,
    async generate(messages, { onText, schema, think }) {
      if (!schema) {
        calls.push('chat')
        onText('Только обсуждение')
      } else if (schema.properties.tool) {
        assert.equal(think, false)
        const tool = schema.properties.tool.enum[1]
        calls.push(tool)
        onText(JSON.stringify({ tool }))
      } else if (schema.properties.action?.enum?.includes('replace_exact')) {
        const { window } = JSON.parse(messages.at(-1).content)
        calls.push(window.text)
        onText(
          JSON.stringify({ action: 'replace_exact', old: 'print(42)', new: 'print(43)', start: 0, end: 0 }),
        )
      } else {
        const { source } = JSON.parse(messages.at(-1).content)
        calls.push(source || 'draft')
        onText(JSON.stringify({ source: source ? 'print(43)' : 'print(42)' }))
      }
      return { tokens: 9, promptTokens: 42, reason: 'stop' }
    },
  }
  const access = {
    restricted: true,
    origin: 'http://127.0.0.1',
    accepts: () => true,
    authenticated: (req) => req.headers['x-session'] === 'owner',
    pair: () => ({ status: 403 }),
  }
  assert.throws(
    () =>
      ekzaServer(dir, { ...gpu, structured: false }, access, {
        branchAgent: true,
      }),
    /structured/,
  )
  const app = ekzaServer(dir, gpu, access, { branchAgent, rust: process.env.KEPOS_TEST_RUST === '1' })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (path, body = {}, token = 'owner') =>
    fetch('http://127.0.0.1:' + app.server.address().port + path, {
      method: 'POST',
      headers: { origin: access.origin, 'x-session': token },
      body: JSON.stringify(body),
    })
  async function send(data) {
    const response = await post('/turn', data)
    assert.equal(response.status, 200)
    const raw = await response.text()
    const events = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.ok(events.every((e) => e.requestId === data.requestId))
    assert.equal(events.at(-1)?.type, 'result', raw)
    return { events, result: events.at(-1), raw }
  }
  return { dir, post, send, calls }
}

test('existing Ekza hosts stay chat-only even with a capable GPU', async (t) => {
  const { post, calls } = await personal(t, false)
  const catalog = await (await post('/catalog')).json()
  assert.equal(catalog.agentScope, undefined)
  assert.equal(catalog.agentAvailable, undefined)
  assert.equal((await post('/turn', turn(create))).status, 403)
  assert.deepEqual(calls, [])
})

test('personal branch capability never grants general files, background work, other models or guest access', async (t) => {
  const { post, send, calls } = await personal(t)
  const catalog = await (await post('/catalog')).json()
  assert.equal(catalog.agentScope, 'branch')
  assert.equal(catalog.core, undefined)
  if (process.env.KEPOS_TEST_RUST === '1') {
    assert.equal(catalog.remoteCore.engine, 'rust')
    assert.ok(catalog.remoteCore.branch.editVariants.includes('plan-v1'))
  }
  assert.equal(catalog.agentAvailable, true)
  assert.equal(catalog.ownerTasks, undefined)
  for (const route of ['/files', '/file-set', '/jobs', '/load', '/start', '/settings', '/release', '/guest'])
    assert.equal((await post(route, { action: 'list' })).status, 403)
  assert.equal((await post('/turn', turn(create), 'guest')).status, 403)
  assert.equal((await post('/turn', turn(create, { model: 'ollama:other' }))).status, 403)
  assert.equal((await post('/turn', turn(create, { selection: { mode: 'chat' } }))).status, 403)
  assert.equal((await post('/turn', turn(create, { command: 'echo hello' }))).status, 400)
  for (const route of ['/send', '/temporary']) {
    assert.equal((await post(route, turn(create))).status, 403)
    assert.equal(
      (
        await post(route, {
          question: create,
          model: 'ollama:fixture',
          file: { name: 'demo.py', version: null },
        })
      ).status,
      403,
    )
  }
  for (const path of ['~/demo.py', '/tmp/demo.py']) {
    const { result, raw } = await send(turn('Создай файл ' + path + ' без запуска'))
    assert.equal(result.execution.outcome, 'needs_input')
    assert.match(raw, /без пути/)
  }
  const invalid = await send(
    turn('Исправь программу', {
      selection: {
        ...agent,
        target: { name: '../demo.py', version: 'a'.repeat(64) },
      },
    }),
  )
  assert.equal(invalid.result.execution.outcome, 'needs_input')
  assert.deepEqual(calls, [])
  const response = await post('/send', {
    question: create,
    model: 'ollama:fixture',
    branch: 'root',
    id: '',
  })
  assert.match(await response.text(), /Только обсуждение/)
  assert.deepEqual(calls, ['chat'])
})

test('phone creates and edits in one branch, replays a receipt once and rejects a replaced file', async (t) => {
  const { dir, post, send, calls } = await personal(t)
  const profiled = { ...agent, draftProfile: 'compact-v1', editProfile: 'precise-v1' }
  const native = process.env.KEPOS_TEST_RUST === '1'
  if (!native) {
    assert.equal((await post('/turn', turn(create, { selection: profiled }))).status, 400)
    assert.deepEqual(calls, [])
  }
  const selection = native ? profiled : agent
  const request = turn(create, { selection })
  const { events, result, raw } = await send(request)
  assert.equal(result.execution.outcome, 'completed')
  assert.equal(result.execution.operation, 'create')
  assert.equal(result.activeFile.name, 'demo.py')
  assert.ok(events.some((e) => e.context?.capacity === 8192))
  assert.doesNotMatch(raw, /print\(42\)/)
  const file = join(dir, 'files', result.id, 'root', 'demo.py')
  assert.equal(readFileSync(file, 'utf8'), 'print(42)')
  assert.equal((await send(request)).result.turn, result.turn)
  assert.deepEqual(calls, ['create', 'draft'])
  const { id } = result
  const read = await (await post('/read', { id, branch: 'root', fileTurn: result.turn })).json()
  assert.equal(read.activeFile.version, result.activeFile.version)
  const target = ({ name, version }) => ({ name, version })
  const edit = (file) =>
    turn('Исправь программу без запуска', {
      id,
      selection: { ...selection, target: target(file) },
    })
  const updated = (await send(edit(result.activeFile))).result
  assert.equal(updated.execution.operation, 'edit')
  assert.equal(updated.execution.outcome, 'completed')
  assert.equal(readFileSync(file, 'utf8'), 'print(43)')
  assert.equal(calls.at(-1), 'print(42)')
  const list = await send(turn('Покажи файлы в этой ветке', { id }))
  assert.equal(list.result.execution.operation, 'list')
  assert.match(list.raw, /demo\.py/)
  writeFileSync(file, 'print(45)')
  const rejected = await send(edit(updated.activeFile))
  assert.notEqual(rejected.result.execution.outcome, 'completed')
  assert.equal(readFileSync(file, 'utf8'), 'print(45)')
})

test('a fork cannot use the parent file even when the owner sends its current version', async (t) => {
  const { dir, post, send } = await personal(t)
  const { result } = await send(turn(create))
  const {
    id,
    activeFile: { name, version },
  } = result
  const fork = await post('/branch', {
    id,
    branch: 'root',
    at: result.turn,
    side: 'question',
    start: 0,
    quote: create,
    title: 'Fork',
  })
  assert.equal(fork.status, 200)
  const { branch } = await fork.json()
  assert.ok(branch && branch !== 'root')
  const attempt = await send(
    turn('Исправь программу без запуска', {
      id,
      branch,
      selection: { ...agent, target: { name, version } },
    }),
  )
  assert.notEqual(attempt.result.execution.outcome, 'completed')
  assert.equal(readFileSync(join(dir, 'files', id, 'root', name), 'utf8'), 'print(42)')
  const list = await send(turn('Покажи файлы в этой ветке', { id, branch }))
  assert.equal(list.result.execution.operation, 'list')
  assert.doesNotMatch(list.raw, /demo\.py/)
})
