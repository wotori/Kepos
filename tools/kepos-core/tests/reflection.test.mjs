// Real SQLite and the release core. Only the model stream is synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../../qwen-runner/history.mjs'
import { modelRuntime } from '../../qwen-runner/kepos/runtime.mjs'
import { createHistoryReader } from '../../qwen-runner/kepos/core-store.mjs'
import { reflectionTokens } from '../../qwen-runner/kepos/reflection.mjs'

const initial = [
  { title: 'Сад философа', questions: [2] },
  {
    title: '  Типы   портов ',
    questions: [3, 1],
    category: ' Электроника ',
    type: 'сравнение',
    tags: ['#Порты'],
  },
]

function fixture(t, rust) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-reflection-'))
  const chats = history(dir, { rust })
  const reader = rust ? createHistoryReader(dir, chats) : undefined
  const other = history(dir)
  const model = 'llama'
  const answer = 'private-answer'
  const { id, turn: a } = chats.begin({ model, question: 'RS-485' }).finish(answer)
  const add = (question, branch = 'root') => chats.begin({ id, model, branch, question }).finish(answer).turn
  const b = add('Эпикур')
  const c = add('RS-232')
  const fork = (at, branch = 'root') =>
    chats.edit('/branch', { id, branch, at, side: 'answer', start: 0, quote: answer, title: 'private-fork' })
      .branch
  const calls = []
  let stream
  const runtime = modelRuntime({
    chats: rust
      ? {
          ...chats,
          reflectionRequest: () => assert.fail('Unexpected legacy reflection'),
          prepareReflection: () => assert.fail('Unexpected full history read'),
        }
      : chats,
    reader,
    rust,
    models: { stop() {} },
    memory: { snapshot: async () => ({ rows: [] }) },
    async generate(model, messages, signal, emit, limit) {
      calls.push({ model, messages, limit })
      stream(emit)
    },
  })
  t.after(() => {
    runtime.stop()
    reader?.stop()
    other.close()
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function reflect(groups, afterStream) {
    const control = new AbortController()
    const progress = []
    stream = (emit) => {
      const raw = JSON.stringify(groups)
      const split = raw.indexOf('}') + 1
      emit(raw.slice(0, split))
      emit(raw.slice(split))
      afterStream?.(control)
    }
    const response = await runtime.analyze('/reflect', { id, model }, control.signal, (p) => progress.push(p))
    assert.equal(response.status, 200)
    return { ...response.body, progress }
  }
  const saved = () => other.graph(id, true).topics
  return { id, other, a, b, c, add, fork, reflect, calls, saved }
}

async function exercise(t, rust) {
  const { a, b, c, add, fork, reflect, calls, saved, other } = fixture(t, rust)
  const ports = {
    title: 'Типы портов',
    category: 'Электроника',
    type: 'Сравнение',
    tags: ['Порты'],
    turns: [a, c],
  }
  const garden = { title: 'Сад философа', turns: [b] }
  const first = await reflect(initial)
  assert.deepEqual(first.topics, [ports, garden])
  assert.deepEqual(saved(), first.topics)
  assert.equal(calls[0].messages[1].content, '1. RS-485\n2. Эпикур\n3. RS-232')
  assert.equal(calls[0].limit, reflectionTokens)
  assert.deepEqual(
    first.progress.map((p) => [p.phase, p.assigned]),
    [
      ['waiting', 0],
      ['grouping', 0],
      ['grouping', 1],
      ['grouping', 3],
      ['checking', undefined],
    ],
  )
  const parent = fork(b)
  const d = add('Какие принципы?', parent)
  const e = add('Какой кабель?')
  const child = fork(d, parent)
  const f = add('А примеры?', child)
  const g = add('Что такое интеграл?')
  const h = add('Как их применять?', child)
  const delta = await reflect([
    { title: 'Матанализ', questions: [4], tags: ['Интеграл'] },
    { title: 'САД ФИЛОСОФА', questions: [5, 1, 3], category: 'Подмена' },
    { title: 'типы портов', questions: [2], tags: ['Подмена'] },
  ])
  assert.deepEqual(JSON.parse(calls[1].messages[1].content), {
    topics: [
      { number: 1, title: ports.title },
      { number: 2, title: garden.title },
    ],
    questions: [
      { number: 1, question: 'Какие принципы?', previousTopic: 2 },
      { number: 2, question: 'Какой кабель?', previousTopic: 1 },
      { number: 3, question: 'А примеры?', previousTopic: 2 },
      { number: 4, question: 'Что такое интеграл?', previousTopic: 1 },
      { number: 5, question: 'Как их применять?', previousTopic: 2 },
    ],
  })
  assert.deepEqual(delta.topics, [
    { ...ports, turns: [a, c, e], sources: [a, c] },
    { ...garden, turns: [b, d, f, h], sources: [b] },
    { title: 'Матанализ', turns: [g], tags: ['Интеграл'] },
  ])
  assert.ok(delta.progress.every((p) => p.total === 5))
  assert.deepEqual(saved(), delta.topics)
  assert.deepEqual(other.sessions().chats[0].labels, {
    categories: ['Электроника'],
    types: ['Сравнение'],
    tags: ['Порты', garden.title, 'Интеграл'],
  })
  assert.deepEqual(await reflect([]), { topics: delta.topics, progress: [] })
  assert.equal(calls.length, 2)
  assert.doesNotMatch(JSON.stringify(calls), /private-/)
  return calls
}

test('native reflection matches JS for nested forks, incremental prompts, labels and cached results', async (t) => {
  assert.deepEqual(await exercise(t, true), await exercise(t, false))
})

for (const rust of [false, true]) {
  test(`bad partitions, cancellation and competing changes cannot overwrite topics (rust=${rust})`, async (t) => {
    const { id, add, other, saved, reflect } = fixture(t, rust)
    const { topics } = await reflect(initial)
    assert.ok(topics)
    add('Первый')
    add('Второй')
    for (const questions of [[1], [1, 1, 2], [1, 3]]) {
      assert.ok((await reflect([{ title: 'Ошибка', questions }])).error)
      assert.deepEqual(saved(), topics)
    }
    const valid = [{ title: 'Новая тема', questions: [2, 1] }]
    assert.ok((await reflect(valid, (control) => control.abort())).error)
    assert.deepEqual(saved(), topics)
    await assert.rejects(
      reflect(valid, () => other.begin({ id, model: 'llama', question: 'Ещё' }).finish('Ответ')),
      /stale/,
    )
    assert.deepEqual(saved(), topics)
    const competing = other.reflectionRequest({ id })
    const winner = [{ title: 'Из другой вкладки', questions: [1, 2, 3] }]
    const late = [{ title: 'Запоздалая тема', questions: [1, 2, 3] }]
    await assert.rejects(
      reflect(late, () => competing.apply(JSON.stringify(winner))),
      /stale/,
    )
    assert.equal(saved().at(-1).title, winner[0].title)
  })
}

test('while grouping, notes and manual labels survive and only the real owner can publish', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-topic-writer-'))
  const host = history(dir, { rust: true })
  const reader = createHistoryReader(dir, host)
  const other = history(dir)
  t.after(() => {
    reader.stop()
    other.close()
    host.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const model = 'fake'
  const { id, turn } = other.begin({ model, question: 'x'.repeat(399) + '🌱' }).finish('private-answer')
  other.begin({ id, model, question: 'RS-485' }).finish('other-answer')
  const job = await reader.reflection(id, t.signal)
  assert.deepEqual(job.messages, other.reflectionRequest({ id }).messages)
  assert.ok(job.messages[1].content.isWellFormed())
  const { Worker } = await import('node:worker_threads')
  const commands = []
  const send = Worker.prototype.postMessage
  t.mock.method(Worker.prototype, 'postMessage', function (msg, ...rest) {
    if (msg?.line) {
      const { command } = JSON.parse(msg.line)
      if (command.type === 'commit' && command.change) commands.push(command.change)
    }
    return send.call(this, msg, ...rest)
  })
  const raw = '[{"title":"  通信  ","questions":[2,1],"type":"сравнение","tags":[42,"# RS-485"]}]'
  assert.throws(() => host.saveReflection(id, 'changed guard', raw), /stale/)
  other.edit('/note', { id, side: 'answer', at: turn, quote: 'private', start: 0, text: 'private-note' })
  host.edit('/directions', {
    id,
    value: { goals: ['Образование'], areas: [' электроника ', 'Электроника', '中文'] },
  })
  assert.equal(commands.at(-1).edit.type, 'directions')
  const result = job.apply(raw)
  assert.equal(commands.at(-1).edit.type, 'reflect')
  assert.doesNotMatch(JSON.stringify(commands), /private-answer|private-note|other-answer/)
  assert.equal(other.graph(id, true).turns[0].ideas[0].text, 'private-note')
  assert.deepEqual(other.graph(id, true).topics, result.topics)
  assert.deepEqual(other.sessions().chats[0].directions, {
    goals: ['Образование'],
    areas: ['Электроника', '中文'],
    manual: true,
  })
  assert.deepEqual(other.sessions().chats[0].labels, {
    categories: [],
    types: ['Сравнение'],
    tags: ['RS-485'],
  })
  host.edit('/directions', { id, value: null })
  assert.equal(commands.at(-1).edit.type, 'reset_directions')
  assert.equal(other.sessions().chats[0].directions.manual, undefined)
  assert.deepEqual(await reader.reflection(id, t.signal), result)
  assert.throws(() => job.apply(raw), /stale/)
  other.begin({ id, model, question: 'Следующий' }).finish('ответ')
  const delayed = await reader.reflection(id, t.signal)
  other.edit('/delete', { id, confirm: true })
  assert.throws(() => delayed.apply('[{"title":"Другой","questions":[1]}]'), /stale/)
  assert.equal(host.list().length, 0)
})
