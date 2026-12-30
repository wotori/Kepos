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
async function start(t, generate, dir, art = false, extra = {}) {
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
  const gpu = {
    structured: art,
    artStream: art,
    model: 'bound',
    contextSize: 4096,
    check: async () => {},
    loaded: async () => null,
    generate,
    ...extra,
  }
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

test('personal stream requires opt-in and does not open terminal routes', async (t) => {
  const { post } = await start(t, async () => assert.fail())
  assert.equal((await (await post('/catalog')).json()).remoteCore.art, undefined)
  for (const route of ['/art/stream', '/art/favorites', '/art/dialogues'])
    assert.equal((await post(route)).status, 403)
})

test('personal stream pins the GPU, saves favorites and streams an archived dialogue', async (t) => {
  let calls = 0
  const reply = 'Можно ли услышать, как растёт лес? ' + 'Сравним запись в безветренный день с записями во время дождя. '.repeat(3).trim()
  const { post } = await start(
    t,
    async (_, { schema, onText }) => {
      calls++
      assert.ok(schema.properties.reply)
      onText(JSON.stringify({ reply }))
      return { reason: 'stop', tokens: 10 }
    },
    undefined,
    true,
  )
  assert.equal((await (await post('/catalog')).json()).remoteCore.art, 1)
  for (const route of ['/art/history', '/art/save']) assert.equal((await post(route)).status, 403)
  const { card } = await (await post('/art/stream', { action: 'card', seed: 1, index: 0 })).json()
  assert.ok(card.body)
  assert.equal((await post('/art/stream', { action: 'save', card })).status, 200)
  const favorites = await (await post('/art/favorites', { action: 'list' })).json()
  assert.equal(favorites.items[0].card.body, card.body)
  const archiveId = randomUUID()
  const generate = (model) =>
    post('/art/stream', {
      action: 'generate',
      progress: true,
      request: {
        model,
        seed: 42,
        index: 0,
        attempt: 0,
        topic: 'Лес',
        recent: [],
        dialogue: {
          lines: [],
          archiveId,
          scene: {
            participants: [
              { name: 'Ада', role: 'Изучает жизнь растений', style: 'storyteller' },
              { name: 'Лев', role: 'Записывает звуки леса' },
            ],
          },
        },
      },
    })
  assert.equal((await generate('ollama:foreign')).status, 403)
  assert.equal(calls, 0)
  const events = await frames(await generate('ollama:bound'))
  assert.equal(events[0].stage, 'generating')
  assert.equal(events.at(-1).card.body, reply)
  assert.equal(calls, 1)
  const saved = await (await post('/art/dialogues', { action: 'list' })).json()
  assert.equal(saved.items[0].id, archiveId)
  const record = await (await post('/art/dialogues', { action: 'read', id: archiveId })).json()
  assert.equal(record.turns[0].card.body, reply)
  assert.equal(record.turns[0].delivery.style, 'storyteller')
  assert.equal(record.turns[0].policy, 'scene-v4')
  assert.equal((await post('/art/stream', { action: 'save', card: record.turns[0].card })).status, 200)
})

test('personal computer routes the selected model through chat, continuations, temporary and art', async (t) => {
  const calls = []
  let present = true
  const alternate = {
    model: 'mtp',
    label: 'Gemma 4 · MTP',
    contextSize: 4096,
    structured: true,
    check: async () => {
      if (!present) throw Error('missing')
    },
    loaded: async () => ({ bytes: 42 }),
    generate: async (_, { onText, schema }) => {
      calls.push('mtp')
      if (schema) onText(JSON.stringify({ reply: 'Какую деталь мы ещё не учли?' }))
      else onText(calls.length === 1 ? 'Начало. ' : 'Ответ.')
      return { reason: calls.length === 1 ? 'length' : 'stop', tokens: 4 }
    },
  }
  const { post } = await start(
    t,
    async (_, { onText }) => {
      calls.push('bound')
      onText('Базовая модель.')
      return { reason: 'stop', tokens: 3 }
    },
    undefined,
    true,
    { computer: 'Desktop', alternatives: [alternate] },
  )
  const menu = await (await post('/catalog')).json()
  assert.equal(menu.remoteCore.computer, 'Desktop')
  assert.deepEqual(
    menu.models.map((m) => m.id),
    ['ollama:bound', 'ollama:mtp'],
  )
  assert.equal(menu.models[1].name, alternate.label)
  const memory = await (await post('/memory')).json()
  assert.deepEqual(
    memory.rows.map((row) => [row.id, row.bytes]),
    [['ollama:mtp', 42]],
  )
  const req = { ...message(), model: 'ollama:mtp' }
  const result = (await frames(await post('/send', req))).at(-1)
  assert.deepEqual(calls, ['mtp', 'mtp'])
  const chat = await (await post('/read', { id: result.id, branch: 'root' })).json()
  assert.equal(chat.turns[0].model, req.model)
  assert.equal((await post('/send', { ...req, model: 'ollama:bound' })).status, 409)
  for (const model of [req.model, 'ollama:bound'])
    await frames(await post('/temporary', { model, question: 'Вопрос', turns: [] }))
  const art = await post('/art/stream', {
    action: 'generate',
    request: {
      model: req.model,
      seed: 42,
      index: 0,
      attempt: 0,
      topic: 'Лес',
      recent: [],
      dialogue: { lines: [] },
    },
  })
  assert.equal(art.status, 200)
  assert.equal((await art.json()).card.body, 'Какую деталь мы ещё не учли?')
  present = false
  assert.deepEqual(
    (await (await post('/catalog')).json()).models.map((m) => m.id),
    ['ollama:bound'],
  )
  for (const model of ['mtp', 'ollama:mtp2', 'ollama:mtp:latest', null])
    assert.equal((await post('/send', { ...message(), model })).status, 403)
  assert.deepEqual(calls, ['mtp', 'mtp', 'mtp', 'bound', 'mtp'])
})
