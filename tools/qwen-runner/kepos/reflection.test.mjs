import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../history.mjs'
import { conversationServer } from '../talk.mjs'
import { reflectionTokens } from './reflection.mjs'

const raw = JSON.stringify([
  { title: 'Философия', questions: [2] },
  { title: 'Сигнал', questions: [3, 1] },
])
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-topics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = history(dir)
  const add = (question, id) => store.begin({ id, model: 'llama', question }).finish('private answer')
  const { id, turn: a } = add('RS-485')
  const { turn: b } = add('Эпикур', id)
  const { turn: c } = add('RS-232', id)
  return {
    dir,
    store,
    id,
    add,
    expected: [
      { title: 'Сигнал', turns: [a, c] },
      { title: 'Философия', turns: [b] },
    ],
  }
}

test('reflection is separate from the graph, prompt, real branches and portable document', (t) => {
  const { dir, store, id, expected, add } = fixture(t)
  const before = store.exportTree(id)
  const job = store.reflectionRequest({ id })
  store.edit('/note', {
    id,
    at: expected[0].turns[0],
    side: 'answer',
    start: 0,
    quote: 'private',
    text: 'personal',
  })
  assert.deepEqual(job.apply(raw).topics, expected)
  assert.deepEqual(history(dir).graph(id, true).topics, expected)
  assert.equal(store.graph(id).topics, undefined)
  assert.equal(store.list()[0].topics, undefined)
  assert.deepEqual(store.list()[0].topicSizes, [2, 1])
  assert.doesNotMatch(JSON.stringify(store.list()), /Сигнал|Философия/)
  assert.deepEqual(store.exportTree(id), before)
  assert.equal(store.edit('/read', { id }).notes[0].text, 'personal')
  assert.doesNotMatch(
    JSON.stringify(store.begin({ id, model: 'llama', question: 'Next' }).messages),
    /Философия|Сигнал/,
  )
  for (const questions of [
    [1, 2],
    [1, 1, 2, 3],
    [1, 2, 4],
    [0, 2, 3],
    [1, '2', 3],
  ]) {
    assert.throws(() => store.reflectionRequest({ id }).apply(JSON.stringify([{ title: 'Bad', questions }])))
  }
  const stale = store.reflectionRequest({ id })
  add('More', id)
  assert.throws(() => stale.apply(raw), /stale/)
  assert.deepEqual(store.graph(id, true).topics, expected)
  const { branch } = store.edit('/branch', {
    id,
    at: expected[0].turns[0],
    side: 'answer',
    start: 0,
    quote: 'private',
    title: 'Fork',
  })
  store.edit('/delete', { id, branch, confirm: true })
  assert.equal(store.graph(id, true).topics, undefined)
  assert.equal(store.sessions().chats[0].labels, undefined)
})

test('authenticated reflection respects memory settings and only sends numbered questions', async (t) => {
  const { dir, id, expected } = fixture(t)
  const calls = []
  const app = conversationServer(
    dir,
    async (model, messages, signal, emit, limit) => {
      calls.push({ model, messages, limit })
      emit(raw)
    },
    '',
    { snapshot: async () => ({ rows: [{ id: 'llama', engine: 'llama' }] }) },
  )
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
  })
  const { origin, hash } = new URL(app.url())
  const post = (model, token = hash.slice(1)) =>
    fetch(origin + '/reflect', {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': token },
      body: JSON.stringify({ id, model }),
    })
  assert.equal((await post('llama', 'no')).status, 403)
  assert.equal((await post('ollama:other')).status, 412)
  assert.deepEqual(await (await post('llama')).json(), { topics: expected })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].limit, reflectionTokens)
  assert.equal(calls[0].messages[1].content, '1. RS-485\n2. Эпикур\n3. RS-232')
})

test('private session labels survive restart and refresh without changing prompts or tree interchange', (t) => {
  const { dir, store, id } = fixture(t)
  store.reflectionRequest({ id }).apply(
    JSON.stringify([
      {
        title: 'Порты',
        questions: [1, 3],
        category: '  Электроника ',
        type: 'сравнение',
        tags: ['#RS-485', ' RS-232 ', '', 22, 'Не '.repeat(20), 'Modbus', 'Extra'],
      },
      { title: 'Сад философа', questions: [2], category: 'Философия', type: 'wrong', tags: 42 },
    ]),
  )
  const labels = {
    categories: ['Электроника', 'Философия'],
    types: ['Сравнение'],
    tags: ['RS-485', 'RS-232', 'Modbus', 'Сад философа'],
  }
  assert.deepEqual(store.sessions().chats[0].labels, labels)
  assert.deepEqual(history(dir).sessions().chats[0].labels, labels)
  assert.doesNotMatch(JSON.stringify(store.sessions()), /private answer|Порты/)
  for (const value of [
    store.list(),
    store.graph(id),
    store.exportTree(id, { layout: 'lines', structure: 'topics' }),
    store.begin({ id, model: 'llama', question: 'Дальше' }).messages,
  ]) {
    assert.doesNotMatch(JSON.stringify(value), /Электроника|Modbus|Сравнение/)
  }
  assert.throws(() => store.reflectionRequest({ id }).apply('[]'))
  assert.deepEqual(store.sessions().chats[0].labels, labels)
  store.reflectionRequest({ id }).apply(raw)
  assert.deepEqual(store.sessions().chats[0].labels, {
    categories: [],
    types: [],
    tags: ['Сигнал', 'Философия'],
  })
})
