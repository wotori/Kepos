// Real owner and terminal bridges, local HTTP, Rust child processes, temporary
// SQLite databases. The model endpoint is the only simulated service.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'
import { createOwnerCore } from '../../qwen-runner/kepos/core-slot.mjs'
import { terminalBridge } from '../../qwen-runner/kepos/terminal.mjs'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { streamChat } from '../../qwen-runner/local.mjs'

const model = 'ollama:fixture'
const memory = { snapshot: async () => ({ rows: [] }) }
const loopback = globalThis.fetch
const chunk = (text) => JSON.stringify({ message: { content: text } }) + '\n'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-daemon-'))
  const launches = []
  const ownerCore = createOwnerCore(dir, (...args) => {
    const child = spawn(...args)
    const commands = []
    const closed = new Promise((resolve) => child.once('close', resolve))
    launches.push({ child, commands, closed })
    const write = child.stdin.write
    child.stdin.write = function (line, ...rest) {
      const input = JSON.parse(line)
      if (input.event) commands.push(input.event.type)
      return write.call(this, line, ...rest)
    }
    return child
  })
  t.after(async () => {
    ownerCore.stop()
    await Promise.all(launches.map((entry) => entry.closed))
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, ownerCore, launches }
}
test('default Rust terminal refuses a cloud selector without falling back to host HTTP', async (t) => {
  const f = fixture(t)
  const http = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected host HTTP'))
  const bridge = terminalBridge(f.dir, { rust: true, ownerCore: f.ownerCore, memory })
  try {
    await assert.rejects(
      bridge.request('/send', { model: 'ollama:cloud-fixture', question: 'test' }, t.signal, () => {}),
      { message: 'not_installed' },
    )
    assert.equal(http.mock.callCount(), 0)
  } finally {
    bridge.close()
  }
})

function fakeProvider(t, complete) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname
    if (path === '/api/tags') return Response.json({ models: [{ name: 'fixture', size: 1, digest: 'fake' }] })
    if (path === '/api/show') return Response.json({ capabilities: ['completion'] })
    assert.equal(path, '/api/chat')
    return new Response(complete(options))
  })
}
async function owner(f) {
  const app = conversationServer(
    f.dir,
    streamChat,
    '',
    memory,
    undefined,
    async () => [],
    null,
    f.dir,
    true,
    true,
    f.ownerCore,
  )
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const { origin, hash } = new URL(app.url())
  const post = async (route, data) => {
    const res = await loopback(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': hash.slice(1) },
      body: JSON.stringify(data),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  async function close() {
    const closing = new Promise((resolve) => app.server.close(resolve))
    app.server.closeAllConnections()
    await closing
  }
  return { post, close }
}

test('local web and terminal owners project the same imported tree without changing the export', async (t) => {
  const web = fixture(t)
  const { post, close } = await owner(web)
  const bridge = terminalBridge(web.dir, { rust: true, memory })
  const legacy = terminalBridge(web.dir, { memory })
  try {
    const pair = (id, branch = 'root') => ({ id, branch, question: 'Question ' + id, answer: 'Answer ' + id })
    const fork = (id, at, parent = 'root') => ({
      id,
      at,
      parent,
      title: id,
      side: 'answer',
      start: 0,
      quote: 'Answer ' + at,
    })
    const { id } = await post('/tree/import', {
      format: 'kepos.tree/v1',
      title: 'Private conversation',
      turns: [pair('r'), pair('p', 'primary'), pair('r2'), pair('n', 'nested'), pair('p2', 'primary')],
      branches: [
        fork('primary', 'r'),
        fork('nested', 'p', 'primary'),
        { ...fork('empty', 'r'), folder: 'nested' },
      ],
    })
    const before = await post('/tree/export', { id })
    const sessions = await post('/sessions', {})
    assert.deepEqual(
      (await post('/list', {})).chats.map((row) => row.id),
      [id],
    )
    assert.equal(sessions.chats[0].id, id)
    for (const [route, data] of [
      ['/sessions', {}],
      ['/search', { query: 'Question' }],
      ['/read', { id, branch: sessions.chats[0].branches[1].id }],
    ]) {
      const wire = (value) => JSON.parse(JSON.stringify(value))
      const expected = wire(await legacy.request(route, data, t.signal))
      assert.deepEqual(await post(route, data), expected)
      assert.deepEqual(wire(await bridge.request(route, data, t.signal)), expected)
    }
    const graph = await post('/graph', { id, withThoughts: true })
    assert.deepEqual(graph.treeShape, {
      version: 1,
      nodes: [
        [0, null, 0, 0],
        [1, 0, 1, 1],
        [0, 0, 1, 0],
        [2, 1, 2, 2],
        [1, 1, 2, 1],
        [3, 0, 1, 3],
      ],
    })
    assert.deepEqual(await bridge.request('/graph', { id }, t.signal), graph)
    const { treeShape, ...rest } = graph
    assert.deepEqual(await legacy.request('/graph', { id }, t.signal), rest)
    const compact = await post('/graph', { id })
    assert.deepEqual(compact.treeShape, treeShape)
    assert.ok(!('ideas' in compact.turns[0]))
    assert.deepEqual(await post('/tree/export', { id }), before)
    assert.ok(!('treeShape' in before))
    // Both maps include the outline from the SQLite snapshot. No second RPC.
    assert.equal(web.launches.flatMap((entry) => entry.commands).filter((name) => name === 'shape').length, 0)
  } finally {
    bridge.close()
    legacy.close()
    await close()
  }
})

test(
  'simultaneous web and TUI owners reuse their own preflight for queue, context, provider and reflection',
  { timeout: 30000 },
  async (t) => {
    const web = fixture(t),
      tui = fixture(t)
    let followup
    fakeProvider(t, ({ body }) => {
      const messages = JSON.parse(body).messages
      if (messages.at(-1)?.content === 'Озёра') followup = messages.slice(1)
      const reply = messages[0].content.startsWith('Сгруппируй')
        ? '[{"title":"Вода","questions":[1,2]}]'
        : 'Ответ'
      return chunk(reply) + '{"done":true}'
    })
    await Promise.all([web.ownerCore.checkCore(), tui.ownerCore.checkCore()])
    const { post, close } = await owner(web)
    const bridge = terminalBridge(tui.dir, {
      rust: true,
      ownerCore: tui.ownerCore,
      memory,
      generate: streamChat,
    })
    try {
      const group = randomUUID()
      async function queue(question) {
        const request = {
          requestId: randomUUID(),
          id: '',
          protocol: 1,
          branch: 'root',
          model,
          question,
          selection: { mode: 'chat' },
          thinking: false,
        }
        return post('/jobs', { action: 'submit', request, group })
      }
      const events = []
      const send = (question) => bridge.request('/send', { model, question }, t.signal, (e) => events.push(e))
      await Promise.all([queue('Реки'), send('Вопрос из терминала')])
      await Promise.all([queue('Озёра'), send('Другой вопрос из терминала')])
      let jobs
      for (let i = 0; i < 500; i++) {
        jobs = (await post('/jobs', { action: 'list' })).jobs
        if (jobs.length === 2 && jobs.every((j) => j.state === 'completed')) break
        await delay(10)
      }
      assert.deepEqual(
        jobs.map((j) => j.state),
        ['completed', 'completed'],
      )
      const { id } = jobs[0]
      assert.equal(id, jobs[1].id)
      assert.equal((await post('/reflect', { id, model })).topics[0].title, 'Вода')
      assert.equal(events.filter((e) => e.id).length, 2)
      assert.equal(web.launches.length, 1)
      assert.equal(tui.launches.length, 1)
      assert.notEqual(web.launches[0].child.pid, tui.launches[0].child.pid)
      const commands = web.launches[0].commands
      for (const type of ['schedule', 'resolve', 'reserve', 'inference', 'provider_data'])
        assert.ok(commands.includes(type), type)
      // Planning and publication now run inside the SQLite reader and writer.
      assert.equal(commands.includes('reflect'), false)
      assert.equal(commands.includes('partition'), false)
      for (const f of [web, tui]) {
        const seen = f.launches[0].commands
        assert.ok(seen.includes('acquire_slot'))
        assert.equal(seen.filter((x) => x === 'describe').length, 1)
        // The second web request continues the chat. The store now resolves
        // its lineage in the read transaction. Both TUI requests start fresh.
        assert.equal(seen.filter((x) => x === 'lineage').length, f === web ? 1 : 2)
        // Fresh, continued and queued conversations all use the same policy.
        assert.equal(seen.filter((x) => x === 'chat_plan').length, 2)
      }
      assert.deepEqual(followup, [
        { role: 'user', content: 'Реки' },
        { role: 'assistant', content: 'Ответ' },
        { role: 'user', content: 'Озёра' },
      ])
      assert.equal(tui.launches[0].commands.filter((x) => x === 'inference').length, 2)
      assert.equal(tui.launches[0].commands.includes('schedule'), false)
      bridge.close()
      await tui.launches[0].closed
      await web.ownerCore.checkCore()
      assert.equal(web.launches.length, 1)
    } finally {
      await close()
    }
    await web.launches[0].closed
    await assert.rejects(web.ownerCore.checkCore(), CoreTransportError)
  },
)

test(
  'child loss interrupts a pending HTTP stream and never commits or replays partial TUI text',
  { timeout: 20000 },
  async (t) => {
    const f = fixture(t)
    const cancelled = Promise.withResolvers()
    let calls = 0
    fakeProvider(t, () => {
      if (++calls > 1) return chunk('Готово') + '{"done":true}'
      return new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(chunk('Начало')))
        },
        cancel: () => cancelled.resolve(),
      })
    })
    const bridge = terminalBridge(f.dir, { rust: true, ownerCore: f.ownerCore, memory, generate: streamChat })
    try {
      await assert.rejects(
        bridge.request('/send', { model, question: 'Не повторять' }, t.signal, (e) => {
          if (e.text === 'Начало') f.launches[0].child.kill('SIGKILL')
        }),
        CoreTransportError,
      )
      await cancelled.promise
      await f.launches[0].closed
      assert.deepEqual((await bridge.request('/sessions', {}, t.signal)).chats, [])
      assert.equal(calls, 1)
      assert.equal(f.launches.length, 1)
      const events = []
      await bridge.request('/send', { model, question: 'Следующий' }, t.signal, (e) => events.push(e))
      assert.ok(events.at(-1).id)
      assert.equal(f.launches.length, 2)
      assert.equal(calls, 2)
    } finally {
      bridge.close()
    }
  },
)
