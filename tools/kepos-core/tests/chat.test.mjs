// Compare the real Rust process to the pre-migration user-visible behavior.
// The synthetic prompt itself must never appear in the planning envelope.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCoreHost, CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'
import { nativeReply } from '../../qwen-runner/kepos/core-chat.mjs'
import { budget } from '../../qwen-runner/kepos/power.mjs'
import { replySettings } from '../../qwen-runner/kepos/prompt.mjs'

const questions = [
  'Чем отличается RS-232 от RS-485?',
  'Нарисуй график функции y = cos(x)',
  'Покажи блок-схему',
  'Что такое интеграл?',
  'plot function x, draw a diagram in Mermaid, use LaTeX',
]
const modes = [
  'auto',
  'short',
  'medium',
  'detailed',
  { mode: 'short', tokens: 1024 },
  { mode: 'medium', tokens: 1023 },
  { mode: 'detailed', tokens: 1 },
  { mode: 'auto', tokens: 4096 },
]
const powers = ['standard', 'eco', 'balanced', 'fast', 'plugged']

test('reply style, numeric overrides, previews and CPU budgets match existing hosts', async (t) => {
  const host = createCoreHost()
  t.after(() => host.stop())
  for (const [i, power] of powers.entries())
    for (const replyLength of modes)
      for (const thinking of ['off', 'quiet', 'preview']) {
        const data = {
          power,
          replyLength,
          model: 'private-model',
          id: 'private-chat',
          ...(thinking === 'quiet'
            ? { replyThinking: true }
            : { selection: { mode: 'chat' }, thinking: thinking === 'preview' }),
        }
        const question = 'private-question ' + questions[i]
        const cpus = i + 1
        const plan = await host.withCore(t.signal, (request) =>
          nativeReply(
            (input) => {
              assert.equal(input.type, 'chat_plan')
              assert.doesNotMatch(JSON.stringify(input), /private|Вопрос|cos|RS-232|интеграл/)
              return request(input)
            },
            data,
            question,
            cpus,
          ),
        )
        const { system, maxTokens } = replySettings(question, replyLength)
        const expected = budget(power, maxTokens, cpus)
        const enough = (expected.limit ?? Infinity) >= 1024
        assert.deepEqual(plan, {
          system,
          maxTokens,
          reply: {
            power: expected,
            preview: thinking === 'preview' && enough,
            quietThinking: thinking === 'quiet' && enough,
          },
        })
        assert.equal(system.includes('plot'), [1, 4].includes(i))
        assert.equal(system.includes('mermaid'), [2, 4].includes(i))
        assert.equal(system.includes('LaTeX'), [3, 4].includes(i))
      }
})

test('old and forged replies cannot enable previews, increase resource limits or set an empty system prompt', async () => {
  const question = questions[0]
  const data = { replyLength: 'medium', power: 'balanced', replyThinking: true }
  const good = {
    system: 'built-in',
    power: 'balanced',
    thinking: 'off',
    threads: 4,
    requested: 1024,
    limit: 128,
  }
  for (const bad of [
    { system: '' },
    { system: 'x'.repeat(4097) },
    { requested: 2048 },
    { threads: 5 },
    { limit: 129 },
    { power: 'plugged' },
    { thinking: 'preview' },
    { thinking: 'quiet' },
  ]) {
    await assert.rejects(
      nativeReply(async () => ({ type: 'chat_ready', plan: { ...good, ...bad } }), data, question, 8),
      CoreTransportError,
    )
  }
  await assert.rejects(
    nativeReply(async () => ({ type: 'selected', plan: good }), data, question, 8),
    CoreTransportError,
  )
})

test('invalid overrides and power modes cannot open a planning request', async () => {
  let calls = 0
  for (const data of [
    { power: 'unknown' },
    { replyLength: null },
    { replyLength: { mode: 'short', tokens: 0 } },
    { replyLength: { mode: 'medium', tokens: 4097 } },
    { replyLength: { mode: 'medium', tokens: 128, other: true } },
  ]) {
    await assert.rejects(
      nativeReply(() => calls++, data, questions[0], 8),
      /power|replyLength/,
    )
  }
  assert.equal(calls, 0)
})
