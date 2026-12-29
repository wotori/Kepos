// Check selection and transport boundaries independently of the SQLite flow.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { recallWindow } from '../../qwen-runner/kepos/core-recall.mjs'
import { CoreTransportError, withCore } from '../../qwen-runner/kepos/core-transport.mjs'
import { beginNative } from '../../qwen-runner/kepos/core-history.mjs'

const recent = { question: 'Как подключить датчик?', answer: 'Напрямую' }
const first = { question: 'Объясни RS485', answer: 'Не отправлять старый ответ' }
const system = { role: 'system', content: 'Ответь кратко' }
const pair = ({ question, answer }) => [
  { role: 'user', content: question },
  { role: 'assistant', content: answer },
]
const current = { role: 'user', content: 'А RS485 подойдёт?' }
const messages = [system, ...pair(recent), current]
const recall = recallWindow([first, recent], current.content, 1)
const fit = { type: 'fit', limit: 256 }

test('recount once with the same tokenizer and keep the original limit, instructions and question', async () => {
  const calls = []
  const window = await recall(messages, 4096, 256, async (input) => {
    calls.push(input)
    return input[1].content === recent.question ? 400 : 500
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], messages)
  assert.deepEqual(calls[1], window.messages)
  assert.equal(window.messages[0], system)
  assert.deepEqual(window.messages.slice(2), messages.slice(2))
  assert.equal(window.limit, 256)
  assert.equal(window.input, 500)
  assert.equal(window.omitted, 1)
  assert.equal(window.recalled, 1)
  assert.equal(window.messages[1].role, 'user')
  assert.ok(window.messages[1].content.endsWith(recent.question))
  assert.ok(window.messages[1].content.includes(first.question))
  assert.ok(!JSON.stringify(window).includes(first.answer))
  assert.equal(messages[1].content, recent.question)
})

test('tokens can evict another pair, never reuse the rendered fork quote or the old answer', async () => {
  const second = { question: 'Сколько нужно проводов?', answer: 'private answer' }
  const input = [
    system,
    { role: 'user', content: 'Цитата private ' + second.question },
    ...pair(second).slice(1),
    ...messages.slice(1),
  ]
  const window = await recallWindow([first, second, recent], current.content, 1)(
    input,
    4096,
    256,
    async (prompt) => (prompt.length > 4 ? 4000 : 300),
  )
  assert.equal(window.recalled, 2)
  assert.equal(window.omitted, 2)
  assert.match(window.messages[1].content, /RS485.*Сколько/)
  assert.doesNotMatch(JSON.stringify(window), /private/)
})

test('no room, exact recount overrun or no retained history leave the baseline intact', async () => {
  for (const [before, after] of [
    [3800, 3800],
    [3730, 3841],
    [3200, 3457],
  ]) {
    let calls = 0
    const window = await recall(messages, 4096, 256, async () => (calls++ ? after : before))
    assert.equal(calls, before === 3800 ? 1 : 2)
    assert.deepEqual(window, { messages, input: before, limit: 256, omitted: 1 })
  }
  const result = await recall(messages, 4096, 256, async (prompt) => (prompt.length > 2 ? 4096 : 300))
  assert.deepEqual(result, { messages: [system, current], input: 300, limit: 256, omitted: 2 })
})

test('cancel after counting the optional extract, before submission', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(
    recall(
      messages,
      4096,
      256,
      async () => {
        if (++calls === 2) controller.abort()
        return 400
      },
      controller.signal,
    ),
    { name: 'AbortError' },
  )
  assert.equal(calls, 2)
})

test('only local term positions and estimates reach Rust, no text, duplicate, code or agent source', async () => {
  const older = [
    first,
    first,
    ...[
      '~/private/xyz',
      'моя ссылка https://example.com',
      'Пароль abc',
      'API_KEY=xyz',
      'код\npass',
      'a'.repeat(241),
    ].map((question) => ({ question })),
    { question: 'Открой программу', execution: { mode: 'agent' } },
  ]
  let seen = false
  const window = await withCore(undefined, (send) =>
    recallWindow([...older, recent], current.content, older.length)(
      messages,
      4096,
      256,
      undefined,
      undefined,
      async (event) => {
        if (event.type === 'recall') {
          seen = true
          assert.equal(event.probe.candidates.length, 1)
          assert.ok(event.probe.candidates[0].terms.some((id) => event.probe.query.includes(id)))
        }
        assert.doesNotMatch(JSON.stringify(event), /RS485|xyz|[а-я]/i)
        return send(event)
      },
    ),
  )
  assert.ok(seen)
  assert.equal(window.recalled, 1)
  assert.doesNotMatch(JSON.stringify(window), /xyz|программу|пароль/i)
})

test('an invalid reply cannot select other positions, repeat a question or bypass the extract budget', async () => {
  for (const indices of [[-1], [1], [0, 0], [0.2], ['0'], null]) {
    const peer = async (event) => (event.type === 'reserve' ? fit : { type: 'recalled', indices })
    await assert.rejects(recall(messages, 4096, 256, undefined, undefined, peer), CoreTransportError)
  }
  const rows = Array.from({ length: 4 }, (_, i) => ({ question: 'тема '.repeat(30) + i }))
  const forged = async (event) =>
    event.type === 'reserve' ? fit : { type: 'recalled', indices: [0, 1, 2, 3] }
  await assert.rejects(
    recallWindow([...rows, recent], current.content, 4)(messages, 4096, 256, undefined, undefined, forged),
    CoreTransportError,
  )
})

test('only saved ordinary text turns are eligible', async () => {
  const turns = [first, recent].map((turn, i) => ({ ...turn, id: String(i), branch: 'root' }))
  const chat = { turns, branches: [] }
  const snapshot = { chat, turns, branch: 'root', question: current.content, system: system.content }
  const repo = { prepareTurn: () => ({ snapshot }) }
  for (const data of [{ selection: { mode: 'agent' } }, { file: {} }, { attachment: {} }]) {
    assert.equal((await beginNative(repo, data)).reserve, undefined)
  }
  assert.equal(typeof (await beginNative(repo, { selection: { mode: 'chat' } })).reserve, 'function')
})
