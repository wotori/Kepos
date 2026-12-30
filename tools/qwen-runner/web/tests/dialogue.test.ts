import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ownerApi, type DialogueEvent, type DialogueRequest } from '../src/api/owner'
import { RequestError } from '../src/api/transport'

const request: DialogueRequest = {
  seed: 33,
  index: 1,
  model: 'local',
  recent: [],
  dialogue: { lines: ['Удивление ведёт к открытию.'], cue: 'А пример?' },
  topic: 'Открытия',
  attempt: 0,
}
const start = { stage: 'generating', speaker: 1 }
const preview = { thinking: 'Начало', truncated: false }
const retry = { stage: 'fallback' }
const card = {
  topic: request.topic,
  title: 'Лев',
  body: 'Вспомни Архимеда.',
  source: 'Диалог',
  accent: 1,
  durationSecs: 10,
}
const lines = (...events: object[]) => events.map((event) => JSON.stringify(event) + '\n').join('')

test('dialogue reports the active speaker and opted-in preview before the final line, including a retry', async (t) => {
  const data = { ...request, thinking: true }
  const { signal } = new AbortController()
  const final = { card, preview: 'Начало', truncated: false, fallback: true }
  const bytes = new TextEncoder()
  const chunk = bytes.encode(lines(start, preview))
  const split = chunk.indexOf(0xd0) + 1
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
      controller.enqueue(chunk.slice(0, split))
      controller.enqueue(chunk.slice(split))
    },
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(readable))
  const events: DialogueEvent[] = []
  const reply = ownerApi('token').dialogue(data, signal, (event) => {
    events.push(event)
    if ('thinking' in event) {
      stream.enqueue(bytes.encode(lines(retry, final)))
      stream.close()
    }
  })
  assert.deepEqual(await reply, final)
  assert.deepEqual(events, [start, preview, retry])
  assert.equal(fetch.mock.callCount(), 1)
  const [path, init] = fetch.mock.calls[0].arguments
  assert.equal(path, '/art/stream')
  assert.equal(init?.method, 'POST')
  assert.equal(init?.signal, signal)
  assert.deepEqual(JSON.parse(String(init?.body)), { action: 'generate', progress: true, request: data })
})

test('dialogue accepts a plain reply and preserves HTTP and in-stream failures without replay', async (t) => {
  const replies = [
    new Response(lines(start, { card: { ...card, preview: 'ignored' }, trail: 'ignored' })),
    new Response(null, { status: 409 }),
    new Response(lines(start, { error: 'Прервано', status: 502 })),
  ]
  const fetch = t.mock.method(globalThis, 'fetch', async () => replies.shift())
  const events: DialogueEvent[] = []
  const run = () => ownerApi('token').dialogue(request, new AbortController().signal, (e) => events.push(e))
  assert.deepEqual(await run(), { card })
  await assert.rejects(run(), (e) => e instanceof RequestError && e.status === 409)
  await assert.rejects(
    run(),
    (e) => e instanceof RequestError && e.status === 502 && e.message === 'Прервано',
  )
  assert.equal(fetch.mock.callCount(), 3)
  assert.deepEqual(events, [start, start])
})

test('dialogue rejects incomplete, duplicated or mixed-speaker streams and unsolicited previews', async (t) => {
  let body = ''
  t.mock.method(globalThis, 'fetch', async () => new Response(body))
  for (body of [
    lines(start),
    lines(start, { card }).trimEnd(),
    lines({ card }),
    lines(start, start, { card }),
    lines(start, { card: { ...card, accent: 0 } }),
    lines(start, preview, { card }),
    lines(start, { card, preview: 'hidden' }),
    lines(start, { card }, { card }),
  ]) {
    const events: DialogueEvent[] = []
    await assert.rejects(
      ownerApi('test').dialogue(request, new AbortController().signal, (e) => events.push(e)),
      /прерван/,
    )
    assert.deepEqual(events, body.startsWith(lines(start)) ? [start] : [])
  }
})

test('aborting a dialogue discards buffered events and never starts a cancelled request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(lines(start, preview, { card })))
  const controller = new AbortController()
  const events: DialogueEvent[] = []
  const run = () =>
    ownerApi('token').dialogue({ ...request, thinking: true }, controller.signal, (event) => {
      events.push(event)
      controller.abort()
    })
  await assert.rejects(run(), { name: 'AbortError' })
  await assert.rejects(run(), { name: 'AbortError' })
  assert.deepEqual(events, [start])
  assert.equal(fetch.mock.callCount(), 1)
})
