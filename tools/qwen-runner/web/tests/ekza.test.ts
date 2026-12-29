import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ownerApi } from '../src/api/owner'
import { InterruptedTurnError, transport } from '../src/api/transport'

test('history edits warn before repeating an unconfirmed save and filter unknown errors', async (t) => {
  const replies = [
    { code: 'outcome_unknown' },
    { code: 'outcome_unknown' },
    { code: 'storage', error: 'Ошибка записи' },
    { code: 'other', error: 'private' },
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift(), { status: 400 }))
  const send = transport('X-Session', { 400: 'Ошибка запроса' }, 'offline')
  await assert.rejects(send('/tree/import', 'test'), InterruptedTurnError)
  await assert.rejects(send('/projects', 'test'), InterruptedTurnError)
  await assert.rejects(send('/branch', 'test'), /Ошибка записи/)
  await assert.rejects(send('/note', 'test'), /Ошибка запроса/)
  assert.equal(replies.length, 0)
})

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

test('Ekza requires a branch-scoped agent and never falls back to chat or a local editor', async (t) => {
  const calls: string[] = []
  let enabled = false
  const host = {
    async request(path: string) {
      calls.push(path)
      return Response.json(
        path === '/catalog'
          ? {
              turnProtocol: 1,
              agentAvailable: true,
              ownerTasks: 1,
              remoteCore: {
                version: 1,
                engine: 'rust',
                branch: {
                  editVariants: ['classic-v1', 'plan-v1'],
                  draftProfiles: true,
                  readers: ['read_private'],
                  gameProbe: true,
                  recovery: true,
                },
              },
              ...(enabled ? { agentScope: 'branch' } : {}),
            }
          : {},
      )
    },
  }
  Object.assign(globalThis, {
    document: { documentElement: { dataset: { ekza: 'true' } } },
    window: { ekzaKepos: host },
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'window')
  })
  const api = ownerApi('', true)
  const signal = new AbortController().signal
  const request = {
    protocol: 1,
    id: '',
    branch: 'root',
    requestId: crypto.randomUUID(),
    thinking: false,
    allowMultiple: false,
    model: 'ollama:fixture',
    question: 'Создай demo.py',
    selection: { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 },
  } as const
  assert.equal((await api.call('/catalog')).agentAvailable, false)
  assert.equal(api.supportsDraftProfiles, false)
  await assert.rejects(api.send(request, signal), /недоступен/)
  enabled = true
  const catalog = await api.call('/catalog')
  assert.equal(catalog.agentAvailable, true)
  assert.equal(catalog.ownerTasks, undefined)
  assert.equal(catalog.core?.recovery, false)
  assert.equal(catalog.core?.gameProbe, false)
  assert.equal(catalog.core?.readers, undefined)
  assert.equal(api.supportsDraftProfiles, true)
  assert.deepEqual(api.editVariants, ['classic-v1', 'plan-v1'])
  await api.send(request, signal)
  await assert.rejects(api.send({ ...request, selection: { mode: 'chat' as const } }, signal), /недоступен/)
  enabled = false
  assert.equal((await api.call('/catalog')).core, undefined)
  assert.equal(api.supportsDraftProfiles, false)
  assert.deepEqual(api.editVariants, [])
  await assert.rejects(api.send(request, signal), /недоступен/)
  assert.deepEqual(calls, ['/catalog', '/catalog', '/turn', '/catalog'])
})
