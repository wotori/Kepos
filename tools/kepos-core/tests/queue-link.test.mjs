// Real owner socket, Rust SQLite writer, Rust scheduler and terminal bridge.
// Only queued generation may outlive the submitting client.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { terminalBridge } from '../../qwen-runner/kepos/terminal.mjs'
import { listenForReopen } from '../../qwen-runner/kepos/reopen.mjs'
import { acceptChat, queueLink } from '../../qwen-runner/kepos/queue-link.mjs'
import { liveLink } from '../../qwen-runner/kepos/live-link.mjs'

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
  const memory = { snapshot: async () => ({ rows: [{ id: 'llama', key: 'private-release-key' }] }) }
  const discover = async () => [{ id: 'llama', name: 'Test model', file: 'private.gguf' }]
  const generate = async (model, messages, signal, emit, limit) => {
    calls.push({ model, question: messages.at(-1).content, limit, signal })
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
    owner.terminal,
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
      live: (data, emit, signal = t.signal) => bridge.request('/live-chat', data, signal, emit),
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
peer.command = ["/not-available/node"]
try:
    client.call(peer, "/catalog")
    assert peer.native and client.can_queue(peer)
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

test('live text goes through the owner and streams before one shared commit', async (t) => {
  const { connect, web, gate, calls } = await fixture(t)
  const peer = connect()
  const menu = await peer.request('/catalog')
  assert.equal(menu.liveChat, 1)
  assert.deepEqual(menu.models, [{ id: 'llama', name: 'Test model', resident: true }])
  assert.deepEqual(menu.loaded, ['llama'])
  assert.doesNotMatch(JSON.stringify(menu), /private/)
  const events = []
  const started = Promise.withResolvers()
  const data = input('Создай demo.py\n🌱')
  const pending = peer.live(data, (event) => {
    events.push(event)
    started.resolve()
  })
  await Promise.race([pending, started.promise])
  assert.deepEqual(events, [{ text: 'start' }])
  assert.equal((await web('/sessions')).chats.length, 0)
  assert.equal((await peer.live(input('another'), () => assert.fail())).status, 409)
  gate.resolve()
  assert.deepEqual(await pending, {})
  assert.equal(events.length, 3)
  assert.deepEqual(events[1], { text: ' finish' })
  const { id, turn } = events[2]
  const saved = await web('/read', { id, branch: 'root' })
  assert.equal(saved.turns.length, 1)
  assert.equal(saved.turns[0].id, turn)
  assert.deepEqual(saved.turns[0].execution, { mode: 'chat', outcome: 'completed' })
  assert.equal(saved.turns[0].answer, 'start finish')
  assert.equal((await peer.live(data, () => assert.fail())).status, 409)
  assert.equal(calls.length, 1)
  assert.deepEqual((await web('/jobs', { action: 'list' })).jobs, [])
})

test('the owner checks the terminal path before generation and allows sibling growth', async (t) => {
  const { connect, gate, calls } = await fixture(t)
  gate.resolve()
  const peer = connect()
  const submit = async (data) => {
    const events = []
    const result = await peer.live(data, (e) => events.push(e))
    if (result.status) return result
    return events.at(-1)
  }
  const { id, turn } = await submit(input('one'))
  assert.ok(id)
  const { branch } = await peer.request('/branch', {
    id,
    branch: 'root',
    at: turn,
    side: 'answer',
    start: 0,
    quote: 'start',
  })
  const next = await submit(input('two', { id, path: [turn] }))
  assert.ok(next.turn)
  const stale = await submit(input('stale', { id, path: [turn] }))
  assert.equal(stale.status, 409)
  const sibling = await submit(input('side', { id, branch, path: [turn] }))
  assert.ok(sibling.turn)
  assert.equal(calls.length, 3)
  const read = await peer.request('/read', { id, branch })
  assert.deepEqual(
    read.turns.map((t) => t.id),
    [turn, sibling.turn],
  )
})

test('losing a live terminal cancels the owner without queuing a retry', async (t) => {
  const { connect, gate, calls, web } = await fixture(t)
  const peer = connect()
  const controller = new AbortController()
  const result = await peer.live(input('stop me'), () => controller.abort(), controller.signal)
  assert.equal(result.status, 504)
  for (let i = 0; i < 100 && !calls[0].signal.aborted; i++) await delay(10)
  assert.equal(calls[0].signal.aborted, true)
  gate.resolve()
  await delay(20)
  assert.equal(calls.length, 1)
  assert.deepEqual((await web('/jobs', { action: 'list' })).jobs, [])
  assert.deepEqual((await web('/sessions')).chats, [])
})

test('the Python editor uses the live owner even with local model access disabled', async (t) => {
  const { home, web, calls, gate } = await fixture(t)
  gate.resolve()
  const source = `
import time
from kepos_tui import app, client
peer=client.Local(rust=True)
peer.command=["/not-available/node"]
try:
    ui=app.App(peer)
    ui.refresh()
    end=time.monotonic()+6
    while ui.busy and time.monotonic()<end:
        ui.poll()
        time.sleep(.01)
    assert peer.native and client.can_live(peer)
    assert ui.models==[("llama","Test model",True)],ui.models
    for question in ("中文测试 🌱","продолжай"):
        ui.compose()
        ui.insert(question)
        ui.handle(chr(13))
        end=time.monotonic()+6
        while ui.busy and time.monotonic()<end:
            ui.poll()
            time.sleep(.01)
        assert not ui.busy and not ui.error and not ui.draft(),ui.message
        assert ui.view["turns"][-1]["answer"]=="start finish"
finally:
    peer.close()
`
  await promisify(execFile)('python3', ['-B', '-c', source], {
    cwd: fileURLToPath(new URL('../../kepos-terminal/', import.meta.url)),
    env: { HOME: home, PATH: process.env.PATH, PYTHONUTF8: '1' },
    timeout: 15000,
  })
  assert.equal(calls.length, 2)
  const { chats } = await web('/sessions')
  assert.equal(chats.length, 1)
  const read = await web('/read', { id: chats[0].id, branch: 'root' })
  assert.deepEqual(
    read.turns.map((t) => t.question),
    ['中文测试 🌱', 'продолжай'],
  )
})

test('live handoff refuses extra permissions, unavailable socket and nonexistent ancestry', async (t) => {
  const { connect, gate, calls, base } = await fixture(t)
  const peer = connect()
  gate.resolve()
  for (const extra of [
    { allowMultiple: true },
    { file: 'hello.py' },
    { selection: { mode: 'agent' } },
    { attachment: {} },
    { path: [{}] },
  ]) {
    assert.equal((await peer.live(input('no', extra), () => assert.fail())).status, 403)
  }
  assert.equal((await peer.live(input('no', { path: ['forged'] }), () => assert.fail())).status, 409)
  chmodSync(join(base, 'launcher'), 0o755)
  assert.equal((await peer.live(input('no'), () => assert.fail())).status, 503)
  assert.equal(calls.length, 0)
})

test('a concurrent deletion after the first token cannot produce a live receipt', async (t) => {
  const { connect, gate, web } = await fixture(t)
  const peer = connect()
  const { id } = await web('/tree/import', {
    format: 'kepos.tree/v1',
    title: 'delete',
    branches: [],
    turns: [{ id: 'q', branch: 'root', question: 'seed', answer: 'initial' }],
  })
  const { turns } = await peer.request('/read', { id })
  const events = []
  const sent = Promise.withResolvers()
  const pending = peer.live(input('late', { id, path: turns.map((t) => t.id) }), (event) => {
    events.push(event)
    sent.resolve()
  })
  await Promise.race([pending, sent.promise])
  assert.deepEqual(events, [{ text: 'start' }])
  await web('/delete', { id, branch: 'root', confirm: true })
  gate.resolve()
  assert.equal((await pending).status, 409)
  assert.equal(
    events.some((e) => e.turn),
    false,
  )
  assert.deepEqual((await web('/sessions')).chats, [])
})

test('live handoff never acknowledges a partial stream, mismatched request or extra frame', async (t) => {
  const base = mkdtempSync('/tmp/kepos-receipt-')
  const dir = join(base, 'conversations')
  for (const d of [dir, join(base, 'launcher')]) mkdirSync(d, { mode: 0o700 })
  const data = input('receipt')
  const receipt = { id: randomUUID(), turn: randomUUID() }
  const frame = (seq, item) => JSON.stringify({ requestId: data.requestId, seq, ...item }) + '\n'
  const delta = frame(1, { text: '🌱' })
  const done = frame(2, { receipt })
  const invalid = [
    delta,
    done,
    delta + done.trimEnd(),
    delta + done + done,
    delta + frame(3, { receipt }),
    delta + frame(2, { receipt, requestId: randomUUID() }),
  ]
  let calls = 0
  const server = createServer((socket) => {
    socket.once('data', () => socket.end(invalid[calls++]))
  })
  server.listen(join(base, 'launcher', 'owner.sock'))
  await once(server, 'listening')
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    rmSync(base, { recursive: true, force: true })
  })
  for (const _ of invalid) {
    const events = []
    const status = await liveLink(dir, t.signal, data, (e) => events.push(e))
    assert.equal(status.status, 504)
    assert.ok(events.every((e) => e.text === '🌱'))
  }
  assert.equal(calls, invalid.length)
})

test('native terminal edits the same library without starting Node or a second SQLite host', async (t) => {
  const { home, web, calls } = await fixture(t)
  const { id } = await web('/tree/import', {
    format: 'kepos.tree/v1',
    title: 'Shared',
    branches: [],
    turns: [{ id: 'seed', branch: 'root', question: 'Signals', answer: 'RS-485 Modbus' }],
  })
  const source = `
import json, sys
from kepos_tui import client
peer=client.Local(rust=True)
peer.command=["/not-available/node"]
def call(route,**data):
    return client.call(peer,route,data)
try:
    cid=sys.argv[1]
    sessions=call("/sessions")
    assert peer.native and peer.child.args==[str(peer.binary),"terminal"]
    assert sessions["chats"][0]["id"]==cid
    assert "private" not in json.dumps(call("/catalog"))
    assert call("/jobs",action="list")=={"jobs":[]}
    root=dict(id=cid,branch="root")
    row=call("/read",**root)["turns"][0]
    assert call("/search",query="Modbus")["hits"][0]["id"]==cid
    anchor=dict(root,at=row["id"],side="answer",start=0,quote="RS-485")
    call("/note",**anchor,text="重点 🎯",marker="note",insight=True)
    assert call("/graph",id=cid,withThoughts=True)["turns"][0]["insights"]==1
    fork=call("/branch",**anchor,question="как это работает?")
    assert fork["branch"]!="root"
    call("/rename",id=cid,branch=fork["branch"],title="Интерфейс")
    call("/directions",**root,value={"areas":["Сигналы"],"goals":[]})
    project=call("/projects",action="create",name="传感器")["project"]
    call("/projects",action="move",id=project["id"],chat=cid)
    peer.rediscover()
    assert call("/sessions")["chats"][0]["project"]==project["id"]
    assert peer.native
    print(fork["branch"])
finally:
    peer.close()
`
  const result = await promisify(execFile)('python3', ['-B', '-c', source, id], {
    cwd: fileURLToPath(new URL('../../kepos-terminal/', import.meta.url)),
    env: { HOME: home, PATH: process.env.PATH, PYTHONUTF8: '1' },
    timeout: 15000,
  })
  const branch = result.stdout.trim()
  const view = await web('/read', { id, branch })
  assert.equal(view.notes[0].text, '重点 🎯')
  assert.equal(view.branches.find((b) => b.id === branch).title, 'Интерфейс')
  const { chats, projects } = await web('/sessions')
  assert.equal(projects[0].name, '传感器')
  assert.equal(chats[0].project, projects[0].id)
  assert.deepEqual(chats[0].directions.areas, ['Сигналы'])
  assert.equal(calls.length, 0)
})

test('the owner checks library privileges even without the Rust client', async (t) => {
  const { base, web, calls } = await fixture(t)
  async function book(route, data) {
    const socket = createConnection({ path: join(base, 'launcher', 'owner.sock') })
    socket.end('book ' + JSON.stringify({ route, data }))
    socket.setEncoding('utf8')
    let response = ''
    for await (const chunk of socket) response += chunk
    return JSON.parse(response)
  }
  for (const [route, data] of [
    ['/jobs', { action: 'cancel' }],
    ['/jobs', { action: 'list', requestId: 'private' }],
    ['/files', {}],
    ['/turn', input('no')],
    ['/load', {}],
    ['/delete', { confirm: true }],
    ['/read', { id: 'x', fileTurn: 'private' }],
    ['/projects', { action: 'remove', id: 'secret' }],
    ['/sessions', { agent: true }],
    ['/catalog', { roots: ['/'] }],
    ['/note', { file: 'private' }],
  ])
    assert.deepEqual(await book(route, data), { status: 403 })
  assert.deepEqual(await book('/sessions', {}), await web('/sessions'))
  assert.equal(calls.length, 0)
})
