import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ekzaServer } from './ekza.mjs'

const encoded = (text) => Buffer.from(text).toString('base64')
const text = { kind: 'text', data: encoded('one question only') }
test('only an authenticated owner sends media. Later prompts, saved chat and export omit the source', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-media-'))
  const calls = []
  const gpu = {
    model: 'test',
    attachments: true,
    contextSize: 8192,
    check: async () => {},
    loaded: async () => null,
    async generate(messages, { onText }) {
      calls.push(messages)
      onText('Result')
      return { tokens: 1 }
    },
  }
  const access = {
    restricted: true,
    origin: 'http://127.0.0.1',
    accepts: () => true,
    pair: () => ({ status: 403 }),
    authenticated: (req) => req.headers['x-session'] === 'test',
  }
  const app = ekzaServer(dir, gpu, access)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + app.server.address().port
  const post = (path, body = {}, token = 'test') =>
    fetch(base + path, {
      method: 'POST',
      headers: { origin: access.origin, 'x-session': token },
      body: JSON.stringify(body),
    })
  assert.equal((await (await post('/catalog')).json()).attachments.version, 1)
  const request = { model: 'ollama:test', question: 'read', attachment: text }
  assert.equal((await post('/send', request, 'wrong')).status, 403)
  for (const path of ['/temporary', '/files', '/turn', '/jobs'])
    assert.equal((await post(path, request)).status, 403)
  assert.equal((await post('/send', { ...request, agent: {} })).status, 403)
  assert.equal(
    (
      await post('/send', {
        ...request,
        attachment: { kind: 'image', data: 'no' },
      })
    ).status,
    400,
  )
  assert.equal((await post('/send', { ...request, extra: 'x'.repeat(33000) })).status, 413)
  assert.equal(calls.length, 0)
  const output = await (await post('/send', request)).text()
  const { id } = JSON.parse(output.trim().split('\n').at(-1))
  assert.ok(id)
  assert.match(calls[0].at(-1).content, /one question only/)
  await (await post('/send', { model: 'ollama:test', id, question: 'continue' })).text()
  assert.equal(calls.length, 2)
  const saved = await (await post('/read', { id, branch: 'root' })).text()
  const exported = await (await post('/tree/export', { id })).text()
  for (const payload of [saved, exported, JSON.stringify(calls[1])]) {
    assert.match(payload, /Result/)
    assert.doesNotMatch(payload, /one question only/)
    assert.ok(!payload.includes(text.data))
  }
})
