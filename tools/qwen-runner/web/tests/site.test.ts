import { test } from 'node:test'
import assert from 'node:assert/strict'
import { complete, discover, endpoint, type Config } from '../src/site/local'
import { readAnswer } from '../src/api/transport'
import { siteClient } from '../src/site/client'

const local: Config = { provider: 'llama', port: 8080, key: 'local-only' }
test('site connection has a fixed loopback destination and never follows server redirects', async (t) => {
  for (const port of [0, 22, 8080.1, 65536, NaN]) assert.throws(() => endpoint({ ...local, port }))
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:8080/v1/models')
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer local-only')
    return Response.json({ data: [{ id: 'test' }] })
  })
  assert.deepEqual(await discover(local, new AbortController().signal), [{ id: 'test', name: 'test' }])
  const { api } = siteClient()
  await assert.rejects(api.call('/memory'))
  await assert.rejects(api.call('/guest', { action: 'status' }))
})
test('Ollama catalogue omits remote models, no access key forwarded', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:8080/api/tags')
    assert.equal(new Headers(options.headers).has('Authorization'), false)
    return Response.json({
      models: [
        { name: 'x:cloud' },
        { name: 'a', remote_model: 'outside' },
        { name: 'b', remote_host: 'host' },
        { name: 'local' },
      ],
    })
  })
  assert.deepEqual(await discover({ ...local, provider: 'ollama' }, new AbortController().signal), [
    { id: 'local', name: 'local' },
  ])
})
test('a partial SSE reply never commits a turn', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
  )
  let partial = ''
  const response = await complete(local, 'test', [], new AbortController().signal, () =>
    assert.fail('unexpected save'),
  )
  await assert.rejects(
    readAnswer(response, (s) => {
      partial += s
    }),
    /прерван/,
  )
  assert.equal(partial, 'partial')
})
