// Real Rust child, synthetic GPU and disposable profile. No remote services.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ekzaServer } from './ekza.mjs'

const origin = 'http://127.0.0.1'
async function start(t, generate, dir) {
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'ekza-relay-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
  }
  const access = {
    restricted: true,
    origin,
    accepts: () => true,
    pair: () => ({ status: 403 }),
    authenticated: (req) => req.headers['x-session'] === 'test',
  }
  const gpu = { model: 'bound', contextSize: 4096, check: async () => {}, loaded: async () => null, generate }
  const app = ekzaServer(dir, gpu, access)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
  })
  const url = origin + ':' + app.server.address().port
  const post = (route, data = {}, signal = AbortSignal.timeout(6000)) =>
    fetch(url + route, {
      method: 'POST',
      headers: { origin, 'x-session': 'test' },
      body: JSON.stringify(data),
      signal,
    })
  return { post, dir }
}
const message = () => ({
  requestId: randomUUID(),
  model: 'ollama:bound',
  question: 'Исследуй',
  branch: 'root',
  id: '',
})
async function frames(response) {
  assert.equal(response.status, 200)
  return (await response.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

test('device continuation reuses the injected adapter, commits once and pins the owner', async (t) => {
  let calls = 0
  const { post, dir } = await start(t, async (messages, { onText }) => {
    if (++calls === 1) {
      onText('Начало. ')
      return { tokens: 3, reason: 'length' }
    }
    assert.match(messages.at(-1).content, /Начало/)
    onText('Конец.')
    return { tokens: 2, reason: 'stop' }
  })
  const req = message()
  const output = await frames(await post('/send', req))
  const result = output.at(-1)
  assert.ok(result.turn)
  assert.equal(output.map((e) => e.text || '').join(''), 'Начало. Конец.')
  assert.equal(result.energy.generation.calls.length, 2)
  assert.equal((await frames(await post('/send', req))).at(-1).turn, result.turn)
  assert.equal((await post('/send', { ...req, question: 'Другая задача' })).status, 409)
  const chat = await (await post('/read', { id: result.id, branch: 'root' })).json()
  assert.equal(chat.turns.length, 1)
  assert.equal(chat.turns[0].answer, 'Начало. Конец.')
  const duplicate = await start(t, () => assert.fail('second owner'), dir)
  assert.equal((await duplicate.post('/sessions')).status, 503)
  assert.equal((await post('/sessions')).status, 200)
  assert.equal(calls, 2)
})

test('client disconnect cancels only its own GPU callback and never retries a write', async (t) => {
  const started = Promise.withResolvers(),
    cancelled = Promise.withResolvers()
  let calls = 0
  const { post } = await start(t, async (messages, { signal, onText }) => {
    ++calls
    onText('Частичный текст')
    signal.addEventListener('abort', cancelled.resolve, { once: true })
    started.resolve()
    await cancelled.promise
    signal.throwIfAborted()
  })
  const source = new AbortController()
  const req = message()
  const response = await post('/send', req, source.signal)
  assert.equal(response.status, 200)
  await started.promise
  assert.deepEqual((await (await post('/sessions')).json()).chats, [])
  source.abort()
  const timeout = AbortSignal.timeout(3000)
  await Promise.race([
    cancelled.promise,
    once(timeout, 'abort').then(() => assert.fail('cancellation not forwarded')),
  ])
  assert.equal((await post('/send', req)).status, 409)
  assert.deepEqual((await (await post('/sessions')).json()).chats, [])
  assert.equal(calls, 1)
})
