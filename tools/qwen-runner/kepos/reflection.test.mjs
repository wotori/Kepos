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
  for (const questions of [
    [1, 2],
    [1, 1, 2, 3],
    [1, 2, 4],
    [0, 2, 3],
    [1, '2', 3],
  ]) {
    assert.throws(() => store.reflectionRequest({ id }).apply(JSON.stringify([{ title: 'Bad', questions }])))
  }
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
  assert.deepEqual(store.reflectionRequest({ id }), { topics: expected })
  add('New', id)
  const stale = store.reflectionRequest({ id })
  add('More', id)
  assert.throws(() => stale.apply(JSON.stringify([{ title: 'New topic', questions: [1] }])), /stale/)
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
  assert.deepEqual(store.graph(id, true).topics, expected)
  assert.deepEqual(store.sessions().chats[0].labels.tags, ['Сигнал', 'Философия'])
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
  // A second client with a different model should never trigger a load or a memory warning.
  assert.deepEqual(await (await post('ollama:other')).json(), { topics: expected })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].limit, reflectionTokens)
  assert.equal(calls[0].messages[1].content, '1. RS-485\n2. Эпикур\n3. RS-232')
})

test('private session labels survive restart and refresh without changing prompts or tree interchange', (t) => {
  const { dir, store, id, add } = fixture(t)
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
  add('Ещё вопрос', id)
  assert.throws(() => store.reflectionRequest({ id }).apply('[]'))
  assert.deepEqual(store.sessions().chats[0].labels, labels)
  store
    .reflectionRequest({ id })
    .apply(JSON.stringify([{ title: 'порты', category: 'Другая', questions: [1] }]))
  assert.deepEqual(store.sessions().chats[0].labels, labels)
})

test('incremental reflection uses the fork anchor and only assigns new questions, even after restart', (t) => {
  const { dir, store, id, add, expected } = fixture(t)
  store.reflectionRequest({ id }).apply(raw)
  const { branch } = store.edit('/branch', {
    id,
    at: expected[1].turns[0],
    side: 'answer',
    start: 0,
    quote: 'private',
    title: 'Fork',
  })
  assert.deepEqual(store.reflectionRequest({ id }), { topics: expected })
  const fork = store.begin({ id, branch, model: 'llama', question: 'И как это понимать?' }).finish('hidden')
  const next = add('Какой кабель?', id)
  const extra = store
    .begin({ id, branch, model: 'llama', question: 'А как работает интеграл?' })
    .finish('hidden')
  const job = history(dir).reflectionRequest({ id })
  assert.doesNotMatch(JSON.stringify(job.messages), /Эпикур|RS-485|RS-232|private|hidden|Fork/)
  const batch = JSON.parse(job.messages[1].content)
  assert.deepEqual(batch.topics, [
    { number: 1, title: 'Сигнал' },
    { number: 2, title: 'Философия' },
  ])
  assert.deepEqual(
    batch.questions.map((q) => [q.number, q.previousTopic]),
    [
      [1, 2],
      [2, 1],
      [3, 2],
    ],
  )
  const delta = JSON.stringify([
    { title: 'Философия', questions: [1] },
    { title: 'Сигнал', questions: [2] },
    { title: 'Матанализ', category: 'Математика', tags: ['Интеграл'], questions: [3] },
  ])
  const competing = store.reflectionRequest({ id })
  assert.throws(() => competing.apply(JSON.stringify([{ title: 'Ошибка', questions: [1, 2] }])))
  assert.deepEqual(store.graph(id, true).topics, expected)
  const { topics } = job.apply(delta)
  assert.deepEqual(
    topics.map((t) => t.turns),
    [[...expected[0].turns, next.turn], [...expected[1].turns, fork.turn], [extra.turn]],
  )
  assert.throws(() => competing.apply(delta), /stale/)
  assert.deepEqual(store.reflectionRequest({ id }), { topics })
  assert.deepEqual(store.sessions().chats[0].labels.categories, ['Математика'])
  store.edit('/delete', { id, branch, confirm: true })
  assert.deepEqual(store.sessions().chats[0].labels.categories, [])
  assert.deepEqual(
    store.graph(id, true).topics.map((t) => t.turns),
    [topics[0].turns, expected[1].turns],
  )
  assert.ok(store.reflectionRequest({ id }).topics)
  assert.doesNotMatch(
    JSON.stringify(store.exportTree(id, { layout: 'lines', structure: 'topics' })),
    /sources/,
  )
  assert.doesNotMatch(JSON.stringify(store.sessions()), /Матанализ|Математика|Интеграл/)
})

test('imported partial topics append missing turns in conversation order and respect the shared topic limit', (t) => {
  const { store, id, add } = fixture(t)
  for (let n = 0; n < 10; n++) add('Q' + n, id)
  const doc = store.exportTree(id, { layout: 'lines', structure: 'original' })
  doc.topics = doc.turns.slice(1).map((t, i) => ({ title: 'T' + i, turns: [t.id] }))
  const clone = store.importTree(doc)
  const job = store.reflectionRequest({ id: clone.id })
  const before = store.graph(clone.id, true)
  assert.deepEqual(JSON.parse(job.messages[1].content).questions, [{ number: 1, question: 'RS-485' }])
  assert.throws(() => job.apply('[{"title":"T12","questions":[1]}]'))
  assert.deepEqual(store.graph(clone.id, true), before)
  const result = job.apply('[{"title":"T0","questions":[1]}]')
  assert.deepEqual(
    result.topics[0].turns,
    before.turns.slice(0, 2).map((t) => t.id),
  )
})

test('reflection progress counts complete groups once, validates before saving and skips old questions', async (t) => {
  const { dir, id, store, expected, add } = fixture(t)
  let output = '```json\n' + raw + '\n```'
  const app = conversationServer(
    dir,
    async (_model, _messages, _signal, emit) => {
      for (const char of output) emit(char)
    },
    '',
    { snapshot: async () => ({ rows: [] }) },
  )
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
  })
  const { origin, hash } = new URL(app.url())
  async function reflect() {
    const response = await fetch(origin + '/reflect', {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': hash.slice(1) },
      body: JSON.stringify({ id, model: 'llama', progress: true }),
    })
    return (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  }
  assert.deepEqual(await reflect(), [
    { progress: { phase: 'waiting', total: 3, assigned: 0 } },
    { progress: { phase: 'grouping', total: 3, assigned: 0 } },
    { progress: { phase: 'grouping', total: 3, assigned: 1 } },
    { progress: { phase: 'grouping', total: 3, assigned: 3 } },
    { progress: { phase: 'checking', total: 3 } },
    { topics: expected },
  ])
  assert.deepEqual(await reflect(), [{ topics: expected }])
  add('New', id)
  output = '[{"title":"X","questions":[1,1]}]'
  const failed = await reflect()
  assert.equal(failed[0].progress.total, 1)
  assert.ok(failed.at(-1).error)
  assert.ok(failed.every((event) => !event.progress?.assigned))
  assert.deepEqual(store.graph(id, true).topics, expected)
})
