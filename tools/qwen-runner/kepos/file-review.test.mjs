import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conversationServer } from '../talk.mjs'

const names = ['index.html', 'app.js']
const sources = {
  'index.html': '<script src="./app.js"></script>',
  'app.js': 'document.title = "First draft"',
}
const request = (id = '') => ({
  protocol: 1,
  requestId: randomUUID(),
  id,
  branch: 'root',
  model: 'llama',
  question: 'Создай сайт с заголовком',
  thinking: false,
  selection: {
    mode: 'agent',
    strategy: 'once',
    maxRepairs: 1,
    checkSeconds: 2,
  },
})
const confirm = (action, token, extra = {}) => ({
  action,
  token,
  confirm: true,
  ...extra,
})

async function owner(t, primary = true) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-review-'))
  const calls = []
  async function generate(model, messages, signal, emit, limit, metrics, schema) {
    if (!schema) {
      emit('Ответ')
      return
    }
    if (schema.properties.names) {
      calls.push('plan')
      emit(JSON.stringify({ names }))
    } else {
      const { file, source } = JSON.parse(messages.at(-1).content)
      calls.push(file)
      emit(JSON.stringify({ source: source ? source + '\n' : sources[file] }))
    }
  }
  const memory = { snapshot: async () => ({ rows: [] }) }
  const app = conversationServer(dir, generate, '', memory, undefined, async () => [], null, dir, primary)
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    app.stop()
    await new Promise((resolve) => {
      app.server.close(resolve)
      app.server.closeAllConnections()
    })
    rmSync(dir, { recursive: true, force: true })
  })
  const { origin, hash } = new URL(app.url())
  async function post(data, status = 200, route = '/file-set', token = hash.slice(1)) {
    const response = await fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': token },
      body: JSON.stringify(data),
    })
    const body = await response.text()
    assert.equal(response.status, status, body.slice(0, 200))
    if (route === '/turn') return JSON.parse(body.trim().split('\n').at(-1))
    return JSON.parse(body)
  }
  async function draft(id = '') {
    const plan = await post({ action: 'plan', request: request(id), names })
    return post(confirm('prepare', plan.token, { names }))
  }
  return { dir, post, draft, calls }
}

test('project preview requires two explicit approvals, one-use tokens and a server-held version', async (t) => {
  const { dir, post, calls } = await owner(t)
  const task = { action: 'plan', request: request() }
  const plan = await post(task)
  await post({ action: 'submit', request: task.request }, 409, '/jobs')
  await post(task.request, 409, '/turn')
  await post(task, 409)
  assert.deepEqual(plan.names, names)
  assert.deepEqual(calls, ['plan'])
  await post(confirm('publish', plan.token), 409)
  await post(confirm('prepare', randomUUID(), { names }), 409)
  await post({ action: 'prepare', token: plan.token, names }, 400)
  await post(confirm('prepare', plan.token, { names: ['index.html', '../app.js'] }), 400)
  assert.deepEqual(calls, ['plan'])
  const stage = await post(confirm('prepare', plan.token, { names }))
  assert.notEqual(stage.token, plan.token)
  assert.deepEqual(calls, ['plan', ...names])
  assert.equal(stage.usage.calls, 3)
  assert.deepEqual(
    stage.preview.files,
    names.map((name) => ({ name, before: null, after: sources[name] })),
  )
  await post(confirm('prepare', plan.token, { names }), 409)
  await post(confirm('publish', randomUUID()), 409)
  await post({ action: 'publish', token: stage.token }, 400)
  await post(confirm('publish', stage.token, { source: 'injected' }), 409)
  assert.equal(existsSync(join(dir, 'files')), false)
  const saved = await post(confirm('publish', stage.token))
  await post(task, 409)
  assert.deepEqual(calls, ['plan', ...names])
  for (const name of names)
    assert.equal(readFileSync(join(dir, 'files', saved.id, 'root', name), 'utf8'), sources[name])
  await post(confirm('publish', stage.token), 409)
  const chat = await post({ id: saved.id, branch: 'root' }, 200, '/read')
  assert.equal(chat.turns.length, 1)
  assert.equal(chat.turns[0].execution.operation, 'files')
  assert.doesNotMatch(JSON.stringify(chat), /First draft|<script/)
  assert.deepEqual((await post({ action: 'inspect' }, 200, '/jobs')).items, [])
})

test('project preview can be discarded and the client cannot broaden a reviewed set at publish time', async (t) => {
  const { post, draft, dir } = await owner(t)
  const stage = await draft()
  await post(confirm('publish', stage.token, { names: [...names, 'other.js'] }), 409)
  await post({ action: 'discard', token: stage.token })
  await post(confirm('publish', stage.token), 409)
  assert.equal(existsSync(join(dir, 'files')), false)
})

test('a later version in the branch invalidates a reviewed set before any write', async (t) => {
  const { post, draft, dir } = await owner(t)
  const first = await post(confirm('publish', (await draft()).token))
  const path = join(dir, 'files', first.id, 'root')
  const update = await draft(first.id)
  assert.equal(update.preview.files[1].before, sources['app.js'])
  const chat = await post(
    {
      ...request(first.id),
      selection: { mode: 'chat' },
      question: 'Обсудим идею',
    },
    200,
    '/turn',
  )
  assert.equal(chat.execution.mode, 'chat')
  await post(confirm('publish', update.token), 409)
  assert.equal(readFileSync(join(path, 'index.html'), 'utf8'), sources['index.html'])
  const next = await draft(first.id)
  writeFileSync(join(path, 'app.js'), '// edited outside')
  await post(confirm('publish', next.token), 400)
  assert.equal(readFileSync(join(path, 'index.html'), 'utf8'), sources['index.html'])
  assert.equal(readFileSync(join(path, 'app.js'), 'utf8'), '// edited outside')
  assert.deepEqual((await post({ action: 'inspect' }, 200, '/jobs')).items, [])
  assert.equal((await post({ id: first.id, branch: 'root' }, 200, '/read')).turns.length, 2)
})

test('project planning rejects incorrect credentials, chat mode and untrusted fields before generation', async (t) => {
  const { post, calls } = await owner(t)
  const data = { action: 'plan', request: request() }
  await post(data, 403, '/file-set', 'other-tab')
  await post({ ...data, request: { ...request(), selection: { mode: 'chat' } } }, 400)
  await post({ ...data, request: { ...request(), command: 'ls' } }, 400)
  await post({ ...data, names: ['~/private.py', 'hello.py'] }, 400)
  await post(
    {
      ...data,
      request: {
        ...request(),
        selection: {
          ...data.request.selection,
          target: { name: 'hello.py', version: 'a'.repeat(64) },
        },
      },
    },
    400,
  )
  assert.equal(calls.length, 0)
  const other = await owner(t, false)
  await other.post(data, 403)
  assert.equal(other.calls.length, 0)
})
