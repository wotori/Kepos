import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyAttachment, attachmentSupport } from './attachments.mjs'
import { ekzaServer } from './ekza.mjs'

const encoded = (text) => Buffer.from(text).toString('base64')
const text = { kind: 'text', data: encoded('one question only') }
const signal = new AbortController().signal

test('one bounded chat attachment is data, never a path, arbitrary URL or agent action', async () => {
  const user = { role: 'user', content: 'translate' }
  const messages = [user]
  for (const bad of [
    null,
    {},
    { kind: 'url', data: 'https://example.com' },
    { ...text, path: '/file' },
    { kind: 'text', data: '!!!' },
    { kind: 'text', data: encoded('x'.repeat(12289)) },
    { kind: 'text', data: '//8=' },
    { kind: 'image', data: encoded('not a JPEG') },
    { kind: 'pdf', first: 1, count: 4, data: encoded('%PDF-') },
    { kind: 'pdf', first: 0, count: 1, data: encoded('%PDF-') },
  ]) {
    await assert.rejects(applyAttachment(bad, messages, signal))
    assert.equal(messages[0], user)
  }
  await assert.rejects(applyAttachment(text, messages, AbortSignal.abort()))
  await applyAttachment(text, messages, signal)
  assert.equal(user.content, 'translate')
  assert.match(messages[0].content, /one question only/)
})

// A complete two-page PDF without fonts or third-party fixtures.
function blankPdf() {
  let pdf = '%PDF-1.4\n'
  const pages = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << >> >>'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    pages,
    pages,
  ]
  let entries = '0000000000 65535 f \n'
  for (const [i, data] of objects.entries()) {
    entries += String(pdf.length).padStart(10, '0') + ' 00000 n \n'
    pdf += i + 1 + ' 0 obj\n' + data + '\nendobj\n'
  }
  return encoded(
    pdf +
      'xref\n0 5\n' +
      entries +
      'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n' +
      pdf.length +
      '\n%%EOF\n',
  )
}

test(
  'PDF scans render the chosen range, stop at EOF and reject missing pages',
  { skip: !attachmentSupport.pdf },
  async () => {
    const attachment = { kind: 'pdf', first: 1, count: 3, data: blankPdf() }
    const messages = [{ role: 'user', content: 'read' }]
    await applyAttachment(attachment, messages, signal)
    assert.equal(messages[0].images.length, 2)
    assert.ok(messages[0].images.every((s) => s.startsWith('/9j/')))
    await applyAttachment({ ...attachment, first: 2 }, messages, signal)
    assert.equal(messages[0].images.length, 1)
    await assert.rejects(applyAttachment({ ...attachment, first: 3 }, messages, signal), /страниц/)
    await assert.rejects(
      applyAttachment({ ...attachment, data: encoded('%PDF-invalid') }, messages, signal),
      /PDF/,
    )
  },
)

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
  const app = ekzaServer(dir, gpu, access, { rust: process.env.KEPOS_TEST_RUST === '1' })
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
