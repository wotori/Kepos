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
