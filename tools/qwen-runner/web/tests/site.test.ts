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

test('manual extraction targets the selected local model once and stores no extra messages', async (t) => {
  const site = siteClient()
  const model = 'test'
  site.connect(local, [{ id: model, name: 'Test' }])
  const calls: object[] = []
  const source = 'Сигнал передаёт разность напряжений.'
  const quote = 'разность напряжений'
  const idea = { text: 'Передача сигнала', quote }
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:8080/v1/chat/completions')
    const data = JSON.parse(String(options.body))
    calls.push(data)
    const content = calls.length === 1 ? source : JSON.stringify([idea])
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n',
    )
  })
  const signal = new AbortController().signal
  const response = await site.api.send(
    { id: '', branch: 'root', model, allowMultiple: false, question: 'Private question' },
    signal,
  )
  const { saved } = await readAnswer(response, () => {})
  const request = { model, id: saved.id, turn: saved.turn!, allowMultiple: false }
  await assert.rejects(site.api.ideas({ ...request, auto: true }, signal))
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await site.api.ideas(request, signal), {
      ideas: [{ ...idea, start: source.indexOf(quote) }],
    })
  assert.equal(calls.length, 2)
  assert.match(JSON.stringify(calls[1]), /разность напряжений/)
  assert.doesNotMatch(JSON.stringify(calls[1]), /Private/)
  const chat = await site.api.call('/read', { id: saved.id, branch: 'root' })
  assert.equal(chat.turns.length, 1)
  assert.equal(chat.turns[0].ideas?.[0].quote, quote)
  const graph = await site.api.call('/graph', { id: saved.id, withThoughts: true })
  assert.equal(graph.turns[0].analyzed, true)
  assert.equal(graph.turns[0].ideas?.[0].kind, 'model')
})

test('browser-only reflection keeps the derived topics in this tab and omits private answers', async (t) => {
  const site = siteClient()
  const model = 'test'
  site.connect(local, [{ id: model, name: model }])
  let sent = 0
  t.mock.method(globalThis, 'fetch', async (_: string, options: RequestInit) => {
    const data = JSON.parse(String(options.body))
    sent++
    if (sent === 3) {
      assert.equal(data.messages[1].content, '1. Сад\n2. Платон')
      assert.doesNotMatch(JSON.stringify(data), /Private/)
    }
    const content =
      sent === 3 ? JSON.stringify([{ title: 'Античная философия', questions: [1, 2] }]) : 'Private answer'
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n',
    )
  })
  const signal = new AbortController().signal
  let id = ''
  for (const question of ['Сад', 'Платон']) {
    const answer = await site.api.send({ id, model, branch: 'root', question, allowMultiple: false }, signal)
    id = (await readAnswer(answer, () => {})).saved.id
  }
  const progress: unknown[] = []
  const { topics } = await site.api.reflect({ id, model, allowMultiple: false }, signal, (p) =>
    progress.push(p),
  )
  assert.deepEqual(progress, [
    { phase: 'waiting', total: 2, assigned: 0 },
    { phase: 'grouping', total: 2, assigned: 0 },
    { phase: 'grouping', total: 2, assigned: 2 },
    { phase: 'checking', total: 2 },
  ])
  assert.equal(topics[0].title, 'Античная философия')
  assert.equal(topics[0].turns.length, 2)
  assert.deepEqual((await site.api.call('/graph', { id, withThoughts: true })).topics, topics)
  assert.equal((await site.api.call('/sessions')).chats[0].branches.length, 0)
  assert.equal((await siteClient().api.call('/sessions')).chats.length, 0)
})
