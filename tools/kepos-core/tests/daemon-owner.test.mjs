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

test(
  'simultaneous web and TUI owners reuse their own preflight for queue, context, provider and reflection',
  { timeout: 30000 },
  async (t) => {
    const web = fixture(t),
      tui = fixture(t)
    fakeProvider(t, ({ body }) => {
      const messages = JSON.parse(body).messages
      const reply = messages[0].content.startsWith('Сгруппируй')
        ? '[{"title":"Вода","questions":[1,2]}]'
        : 'Ответ'
      return chunk(reply) + '{"done":true}'
    })
    await Promise.all([web.ownerCore.checkCore(), tui.ownerCore.checkCore()])
    const { post, close } = await owner(web)
    const bridge = terminalBridge(tui.dir, { rust: true, ownerCore: tui.ownerCore, memory })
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
      for (const type of [
        'schedule',
        'resolve',
        'reserve',
        'inference',
        'provider_data',
        'reflect',
        'partition',
      ])
        assert.ok(commands.includes(type), type)
      for (const f of [web, tui]) {
        const seen = f.launches[0].commands
        assert.ok(seen.includes('acquire_slot'))
        assert.equal(seen.filter((x) => x === 'describe').length, 1)
        assert.equal(seen.filter((x) => x === 'lineage').length, 2)
      }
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
    const bridge = terminalBridge(f.dir, { rust: true, ownerCore: f.ownerCore, memory })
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
