import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { personalAccess } from '../../qwen-runner/kepos/remote.mjs'
import { quickAccess } from '../../qwen-runner/kepos/quick.mjs'

test('a temporary tunnel must keep the original gate open even after pairing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-quick-core-'))
  const access = quickAccess('owner@example.invalid')
  const app = conversationServer(
    dir,
    async () => assert.fail('unexpected generation'),
    '',
    {},
    undefined,
    async () => [],
    access,
    dir,
    true,
    true,
  )
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.stop()
    const closed = once(app.server, 'close')
    app.server.close()
    app.server.closeAllConnections()
    await closed
    rmSync(dir, { recursive: true, force: true })
  })
  const host = 'fixture.trycloudflare.com'
  const origin = 'https://' + host
  async function post(path, body = {}, token = '') {
    const req = request({
      hostname: '127.0.0.1',
      port: app.server.address().port,
      path,
      method: 'POST',
      headers: { host, origin, 'x-forwarded-proto': 'https', 'x-session': token },
    })
    const response = once(req, 'response')
    req.end(JSON.stringify(body))
    const [res] = await response
    let text = ''
    for await (const part of res) text += part
    return { status: res.statusCode, data: JSON.parse(text) }
  }
  const auth = { code: access.code }
  assert.equal((await post('/pair', auth)).status, 403)
  access.origin = origin
  assert.equal((await post('/catalog')).status, 403)
  const {
    data: { token },
  } = await post('/pair', auth)
  assert.ok(token)
  const { data } = await post('/catalog', {}, token)
  assert.deepEqual(data.remoteCore, { version: 1, engine: 'rust', treeShape: 1 })
  assert.equal((await post('/turn', {}, token)).status, 403)
  access.origin = null
  assert.equal((await post('/sessions', {}, token)).status, 403)
})

// Stand in only for Serve and TLS. Use the actual terminal client, pairing,
// HTTP stream and SQLite profile, without a network or user's profile.
const terminal = String.raw`
import http.client, json, os
from kepos_tui import client

class Relay(http.client.HTTPConnection):
    def __init__(self, host, port, **kwargs):
        assert (host,port) == ('home.test.ts.net',8787)
        super().__init__('127.0.0.1', int(os.environ['TEST_PORT']), **kwargs)

    def request(self, method, path, body=None, headers=None, **kwargs):
        proxy = dict(headers)
        proxy.update({'X-Forwarded-Host': headers['Host'], 'X-Forwarded-Proto':'https',
                      'Tailscale-User-Login':'owner@example.invalid'})
        return super().request(method, path, body, proxy, **kwargs)

http.client.HTTPSConnection = Relay
peer = client.Remote('https://home.test.ts.net:8787')
peer.pair(os.environ['TEST_PAIR'])
catalog = client.call(peer, '/catalog')
assert catalog['remoteCore'] == {'version':1, 'engine':'rust', 'treeShape':1}
assert not {'core','turnProtocol','ownerTasks','agentAvailable','liveChat','queueChat'}.intersection(catalog)
events = []
receipt = client.call(peer, '/send', {'question':'Привет', 'model':'llama','id':'','branch':'root'}, emit=events.append)
assert ''.join(events) == 'Один ответ'
graph = client.call(peer,'/graph',{'id':receipt['id'],'withThoughts':True})
assert graph['treeShape']['version'] == 1
assert [x['id'] for x in graph['turns']] == [receipt['turn']]
print(json.dumps(receipt))
`

test('a remote terminal shares the Rust owner history and model slot without desktop privileges', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'kepos-remote-core-'))
  const dir = join(home, 'conversations')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const host = 'home.test.ts.net:8787'
  const access = personalAccess({
    login: 'owner@example.invalid',
    scheme: 'https',
    host,
    origin: 'https://' + host,
  })
  let calls = 0
  async function serve(remote, generate) {
    const app = conversationServer(
      dir,
      generate,
      '',
      { snapshot: async () => ({ rows: [] }) },
      undefined,
      async () => [{ id: 'llama', name: 'test' }],
      remote,
      home,
      true,
      true,
    )
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    t.after(async () => {
      app.stop()
      const done = once(app.server, 'close')
      app.server.close()
      app.server.closeAllConnections()
      await done
    })
    return app
  }
  const owner = await serve(null, async () => assert.fail('duplicate generation'))
  const url = new URL(owner.url())
  const local = (path, data = {}) =>
    fetch(url.origin + path, {
      method: 'POST',
      headers: { Origin: url.origin, 'X-Session': url.hash.slice(1) },
      body: JSON.stringify(data),
    })
  const remote = await serve(access, async (_model, messages, _signal, emit) => {
    calls++
    assert.equal(messages.at(-1).content, 'Привет')
    emit('Один ')
    assert.equal((await (await local('/memory')).json()).busy, true)
    assert.equal((await local('/send', { question: 'duplicate', model: 'llama' })).status, 409)
    assert.deepEqual((await (await local('/sessions')).json()).chats, [])
    emit('ответ')
  })
  for (const key of ['share', 'queueChat', 'terminal']) assert.equal(remote[key], undefined)
  const { stdout } = await promisify(execFile)('python3', ['-B', '-c', terminal], {
    env: {
      HOME: home,
      PATH: process.env.PATH,
      PYTHONUTF8: '1',
      TEST_PORT: String(remote.server.address().port),
      TEST_PAIR: access.code,
    },
    cwd: fileURLToPath(new URL('../../kepos-terminal/', import.meta.url)),
    timeout: 20000,
  })
  assert.equal(calls, 1)
  const { id, turn } = JSON.parse(stdout)
  assert.deepEqual(
    (await (await local('/sessions')).json()).chats.map((c) => c.id),
    [id],
  )
  const graph = await (await local('/graph', { id })).json()
  assert.deepEqual(
    graph.turns.map((t) => t.id),
    [turn],
  )
  assert.equal((await (await local('/memory')).json()).busy, false)
})
