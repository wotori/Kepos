// Real owner socket, Rust SQLite writer, Rust scheduler and terminal bridge.
// Only the model is simulated; completion must outlive the submitting client.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { terminalBridge } from '../../qwen-runner/kepos/terminal.mjs'
import { listenForReopen } from '../../qwen-runner/kepos/reopen.mjs'
import { acceptChat, queueLink } from '../../qwen-runner/kepos/queue-link.mjs'

const input = (question, extra = {}) => ({
  id: '',
  branch: 'root',
  model: 'llama',
  replyLength: 'short',
  thinking: false,
  question,
  requestId: randomUUID(),
  path: [],
  ...extra,
})

async function fixture(t) {
  const home = mkdtempSync('/tmp/kepos-shared-'),
    base = join(home, 'Library/Application Support/QwenRunner'),
    dir = join(base, 'conversations')
  const calls = []
  const gate = Promise.withResolvers()
  const memory = { snapshot: async () => ({ rows: [] }) }
  const discover = async () => []
  const generate = async (model, messages, signal, emit, limit) => {
    calls.push({ model, question: messages.at(-1).content, limit })
    emit('start')
    await gate.promise
    signal.throwIfAborted()
    emit(' finish')
    return { finishReason: 'stop', usage: { input: 120, output: 12, estimated: false } }
  }
  const owner = conversationServer(dir, generate, '', memory, undefined, discover, null, base, true, true)
  const bridges = new Set()
  let launcher
  t.after(async () => {
    gate.resolve()
    for (const peer of bridges) peer.close()
    launcher?.close()
    owner.stop()
    owner.server.closeAllConnections()
    await new Promise((resolve) => owner.server.close(resolve))
    rmSync(home, { recursive: true, force: true })
  })
  owner.server.listen(0, '127.0.0.1')
  await once(owner.server, 'listening')
  launcher = await listenForReopen(
    base,
    () => assert.fail('queue must not open browser'),
    true,
    owner.queueChat,
  )
  const url = new URL(owner.url())
  async function web(route, data = {}) {
    const res = await fetch(url.origin + route, {
      method: 'POST',
      headers: { Origin: url.origin, 'Content-Type': 'application/json', 'X-Session': url.hash.slice(1) },
      body: JSON.stringify(data),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  function connect() {
    const bridge = terminalBridge(dir, {
      discover,
      memory,
      rust: true,
      generate: async () => assert.fail('terminal generated'),
    })
    bridges.add(bridge)
    return {
      request: (route, data = {}) =>
        bridge.request(route, data, t.signal, () => assert.fail('foreground event')),
      close() {
        bridge.close()
        bridges.delete(bridge)
      },
    }
  }
  async function wait(id, state) {
    for (let i = 0; i < 200; i++) {
      const row = (await web('/jobs', { action: 'list' })).jobs.find((j) => j.requestId === id)
      if (row?.state === state) return row
      if (row && !['running', 'queued'].includes(row.state)) assert.fail(JSON.stringify(row))
      await delay(15)
    }
    assert.fail('state ' + state)
  }
  return { base, home, dir, web, connect, wait, calls, gate }
}

test('the Python editor submits through the real stdio client and exits before inference completes', async (t) => {
  const { home, web, wait, gate, calls } = await fixture(t)
  const source = `
import time
from kepos_tui import app, client
peer = client.Local(rust=True)
# Keep catalog discovery offline. The only model is the owner fixture.
peer.command[1:1] = ["--import", "data:text/javascript,globalThis.fetch%3Dasync()%3D%3E%7Bthrow%20Error()%7D"]
try:
    client.call(peer, "/catalog")
    assert client.can_queue(peer)
    ui = app.App(peer)
    ui.model = "llama"
    ui.compose()
    ui.insert("来自终端 🌱")
    ui.handle(chr(20))
    end = time.monotonic() + 6
    while ui.busy and time.monotonic() < end:
        ui.poll()
        time.sleep(0.01)
    assert not ui.busy and not ui.error and not ui.draft(), ui.message
finally:
    peer.close()
`
  await promisify(execFile)('python3', ['-B', '-c', source], {
    cwd: fileURLToPath(new URL('../../kepos-terminal/', import.meta.url)),
    env: { HOME: home, PATH: process.env.PATH, PYTHONUTF8: '1' },
    timeout: 15000,
  })
  const [job] = (await web('/jobs', { action: 'list' })).jobs
  assert.equal(job.question, '来自终端 🌱')
  await wait(job.requestId, 'running')
  gate.resolve()
  await wait(job.requestId, 'completed')
  assert.equal(calls.length, 1)
})

test('one owner accepts one chat, survives terminal disconnect and exposes the same receipt to both clients', async (t) => {
  const { web, connect, wait, calls, gate } = await fixture(t)
  const a = connect()
  assert.equal((await a.request('/catalog')).queueChat, 1)
  const data = input('Создай файл demo.py 🌿')
  const first = await a.request('/queue-chat', data)
  assert.deepEqual(first, { requestId: data.requestId, state: 'queued' })
  a.close()
  await wait(data.requestId, 'running')
  const b = connect()
  const [active] = (await b.request('/jobs', { action: 'list' })).jobs
  assert.equal(active.mode, 'chat')
  assert.equal(active.state, 'running')
  assert.equal((await b.request('/queue-chat', data)).state, 'running')
  assert.equal((await b.request('/queue-chat', { ...data, question: 'changed' })).status, 409)
  gate.resolve()
  const done = await wait(data.requestId, 'completed')
  const [saved] = (await b.request('/jobs', { action: 'list' })).jobs
  assert.equal(saved.turn, done.turn)
  assert.equal(saved.id, done.id)
  assert.equal((await b.request('/queue-chat', data)).state, 'completed')
  const view = await b.request('/read', { id: done.id, branch: done.branch })
  assert.equal(view.turns.length, 1)
  assert.equal(view.turns[0].answer, 'start finish')
  assert.equal(view.turns[0].question, data.question)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].limit, 256)
  assert.equal((await web('/jobs', { action: 'list' })).jobs.length, 1)
})

test('a web submission and terminal follow-up share one FIFO on an existing branch', async (t) => {
  const { connect, wait, web, gate, calls } = await fixture(t)
  const { request } = connect()
  const { id } = await web('/tree/import', {
    format: 'kepos.tree/v1',
    title: 'Seed',
    branches: [],
    turns: [{ id: 'q1', branch: 'root', question: 'seed', answer: 'initial' }],
  })
  const { turns } = await request('/read', { id })
  const { path, ...first } = input('from web', { id })
  const result = await web('/jobs', {
    action: 'submit',
    request: { ...first, protocol: 1, selection: { mode: 'chat' } },
  })
  assert.equal(result.job.state, 'queued')
  await wait(first.requestId, 'running')
  const second = input('from terminal', { id, path: turns.map((t) => t.id) })
  assert.equal((await request('/queue-chat', second)).state, 'queued')
  assert.equal((await web('/jobs', { action: 'list' })).jobs.length, 2)
  gate.resolve()
  await wait(first.requestId, 'completed')
  await wait(second.requestId, 'completed')
  assert.deepEqual(
    calls.map((c) => c.question),
    ['from web', 'from terminal'],
  )
  assert.deepEqual(
    (await request('/read', { id })).turns.map((t) => t.question),
    ['seed', 'from web', 'from terminal'],
  )
})

test('stale ancestry cannot create a row, sibling growth is allowed, and a rejected submission does not stop the queue', async (t) => {
  const { connect, wait, web, gate, calls } = await fixture(t)
  gate.resolve()
  const { request } = connect()
  async function send(data) {
    assert.equal((await request('/queue-chat', data)).state, 'queued')
    return wait(data.requestId, 'completed')
  }
  const { id, turn } = await send(input('first'))
  const { branch } = await request('/branch', {
    id,
    branch: 'root',
    at: turn,
    side: 'answer',
    start: 0,
    quote: 'start',
  })
  const next = await send(input('continue', { id, path: [turn] }))
  const stale = input('stale', { id, path: [turn] })
  for (const path of [[], [next.turn], [turn], [next.turn, turn]]) {
    assert.equal((await request('/queue-chat', { ...stale, path })).status, 409)
  }
  assert.equal((await web('/jobs', { action: 'list' })).jobs.length, 2)
  const child = await send(input('child', { id, branch, path: [turn] }))
  assert.equal(child.branch, branch)
  assert.equal(child.id, id)
  assert.equal(calls.length, 3)
  assert.deepEqual(
    (await request('/read', { id, branch })).turns.map((t) => t.id),
    [turn, child.turn],
  )
})

test('private chat handoff has no agent, upload, lifecycle or path override, and fails closed on loose permissions', async (t) => {
  const { base, dir, web } = await fixture(t)
  for (const extra of [
    { selection: { mode: 'agent' } },
    { file: 'demo.py' },
    { action: 'cancel' },
    { allowMultiple: true },
    { path: [{}] },
    { group: randomUUID() },
    { replyLength: 'other' },
  ]) {
    const data = input('question', extra)
    assert.equal((await queueLink(dir, t.signal, data)).status, 403)
    assert.equal(
      (await acceptChat(JSON.stringify(data), () => assert.fail('invalid submission'))).status,
      403,
    )
  }
  chmodSync(join(base, 'launcher'), 0o755)
  assert.equal((await queueLink(dir, t.signal, input('question'))).status, 503)
  assert.deepEqual((await web('/jobs', { action: 'list' })).jobs, [])
})
