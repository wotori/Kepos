import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ownerApi } from '../src/api/owner'
import { transport } from '../src/api/transport'

test('only an explicitly hosted owner session uses the injected Ekza connection', async (t) => {
  const calls: string[] = []
  const page = { documentElement: { dataset: { ekza: 'true' } } }
  const host = {
    ekzaKepos: {
      async request(path: string, data: object) {
        assert.deepEqual(data, {})
        calls.push(path)
        return Response.json({ models: [] })
      },
    },
  }
  Object.assign(globalThis, { document: page, window: host })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'window')
  })
  t.mock.method(globalThis, 'fetch', async () => {
    calls.push('http')
    return Response.json({})
  })
  await ownerApi('', true).call('/catalog')
  await transport('X-Guest', {}, '')('/catalog', 'guest')
  page.documentElement.dataset.ekza = 'false'
  await ownerApi('local', false).call('/catalog')
  assert.deepEqual(calls, ['/catalog', 'http', 'http'])
})

test('reflection accepts old JSON hosts and requires a final receipt on a streamed connection', async (t) => {
  const saved = { topics: [{ title: 'Тема', turns: ['a', 'b'] }] }
  const progress = { phase: 'grouping', total: 2, assigned: 1 }
  const line = JSON.stringify({ progress }) + '\n'
  const replies = [
    JSON.stringify(saved),
    line,
    line + '{"error":"Не сохранено"}\n',
    line + JSON.stringify(saved) + '\n',
  ]
  t.mock.method(globalThis, 'fetch', async () => new Response(replies.shift()))
  const events: unknown[] = []
  const run = () =>
    ownerApi('test').reflect(
      { id: 'chat', model: 'llama', allowMultiple: false },
      new AbortController().signal,
      (event) => events.push(event),
    )
  assert.deepEqual(await run(), saved)
  assert.deepEqual(events, [])
  await assert.rejects(run(), /прервана/)
  await assert.rejects(run(), /Не сохранено/)
  assert.deepEqual(await run(), saved)
  assert.deepEqual(events, [progress, progress, progress])
})
