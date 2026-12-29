// Real task budget, Rust editor, planner and assessment transport. Only the
// local model, destination and program check are fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bindCore, createCoreHost } from '../../qwen-runner/kepos/core-transport.mjs'
import { harness } from '../../qwen-runner/kepos/harness.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'

const source =
  'def bonus(n):\n    return n + 4\n' +
  '# private padding\n'.repeat(100) +
  'def scale(n):\n    return n * 2\n'
const expected = source.replace('n + 4', 'n + 5').replace('n * 2', 'n * 3')
const goals = [
  { quote: 'В функции bonus прибавь пять', symbol: 'bonus' },
  { quote: 'В функции scale умножь на три', symbol: 'scale' },
]
const edit = (old, value) => ({ action: 'replace_exact', start: 0, end: 0, old, new: value })
const first = edit('n + 4', 'n + 5')
const second = edit('n * 2', 'n * 3')
const partial = { goal_1: 1, goal_2: 0 }
const complete = { goal_1: 1, goal_2: 2 }
const replies = [{ goals }, first, partial, second, complete]

async function run(t, { answers = replies, maxCalls = 10, review = null, check = false } = {}) {
  const host = createCoreHost()
  t.after(() => host.stop())
  const question =
    'Исправь demo.py ' +
    (check ? 'и проверь запуск' : 'без запуска') +
    '. ' +
    goals.map((g) => g.quote).join('. ') +
    '.'
  const calls = [],
    checks = [],
    writes = [],
    events = []
  const emit = (event) => events.push(event)
  const sequence = [{ tool: 'edit' }, ...answers]
  const generate = async (_, messages, signal, chunk, limit, meter, { properties }) => {
    meter.bindModel('pinned-model')
    calls.push({ messages, properties })
    chunk(JSON.stringify(sequence.shift()))
    return { finishReason: 'stop', usage: { input: 120, output: 20, estimated: false } }
  }
  const budget = taskBudget({ model: 'fake', generate, emit, maxCalls })
  const file = {
    name: 'demo.py',
    source,
    validate() {},
    commit(target, text) {
      writes.push(text)
      return { name: 'demo.py', version: 'a'.repeat(64) }
    },
  }
  const job = await bindCore(
    { ...host, editReview: review },
    harness,
  )({
    rust: true,
    data: { model: 'fake', question },
    files: { action: () => file },
    budget,
    emit,
    agent: { mode: 'agent', editProfile: 'plan-v1', strategy: 'repair', maxRepairs: 1, checkSeconds: 2 },
    messages: [
      { role: 'system', content: 'private-system' },
      { role: 'user', content: 'private-history' },
      { role: 'assistant', content: 'private-answer' },
      { role: 'user', content: question },
    ],
    check: async ({ source }) => {
      checks.push(source)
      return { status: 'ok', detail: 'OK' }
    },
  })
  assert.deepEqual(writes, [])
  const receipt = job.finish({ id: 'target', branch: 'root' })
  assert.doesNotMatch(
    JSON.stringify({ events, receipt }),
    /private-padding|private padding|private-history|return n/,
  )
  return { calls, writes, checks, events, question }
}

test('the checklist reveals one function at a time and publishes only the complete draft', async (t) => {
  const { calls, writes, checks, events, question } = await run(t)
  assert.deepEqual(writes, [expected])
  assert.deepEqual(checks, [])
  assert.equal(calls.length, 6)
  assert.equal(calls[1].messages.at(-1).content, question)
  for (const i of [1, 3, 5]) {
    assert.equal(calls[i].messages.length, 2)
    assert.doesNotMatch(JSON.stringify(calls[i].messages), /private/)
  }
  const payload = (i) => JSON.parse(calls[i].messages.at(-1).content)
  assert.equal(payload(2).window.text, 'def bonus(n):\n    return n + 4\n')
  assert.equal(payload(4).window.text, 'def scale(n):\n    return n * 2\n')
  assert.deepEqual(payload(4).pendingGoals, [2])
  assert.equal(Object.keys(payload(4)).at(-1), 'request')
  assert.match(JSON.stringify(payload(4).memory), /n \+ 5/)
  assert.deepEqual(calls[3].properties.goal_2.enum, [0])
  assert.deepEqual(calls[5].properties.goal_2.enum, [0, 2])
  assert.equal(payload(5).changes.length, 2)
  assert.match(JSON.stringify(events), /По плану · 1 из 2/)
})

test('assessment does not bypass specialist review or the requested host check', async (t) => {
  const ok = { verdict: 'ok' }
  const { calls, writes, checks } = await run(t, {
    review: 'serial',
    check: true,
    answers: [...replies, ok, ok],
  })
  assert.equal(calls.filter((c) => c.properties.verdict).length, 2)
  assert.deepEqual(writes, [expected])
  assert.deepEqual(checks, [expected])
})

test('a planner cannot invent goals, repeat text, reorder it or supply commands', async (t) => {
  for (const plan of [
    [],
    [goals[1], goals[0]],
    [goals[0], goals[0]],
    [{ quote: 'some other task', symbol: '' }],
    [{ ...goals[0], symbol: 'scale' }],
    [{ ...goals[0], symbol: 'run me' }],
  ]) {
    const { calls, writes, checks } = await run(t, { answers: [{ goals: plan }], check: true })
    assert.equal(calls.length, 2)
    assert.deepEqual(writes, [])
    assert.deepEqual(checks, [])
  }
})

test('a missing, unrelated or invented proof, stalled plan or exhausted budget cannot publish a partial edit', async (t) => {
  for (const opts of [
    { answers: [{ goals }, first, { goal_1: 1 }] },
    { answers: [{ goals }, first, { goal_1: 1, goal_2: 1 }] },
    { answers: [{ goals }, first, { goal_1: 2, goal_2: 0 }] },
    { answers: [{ goals }, first, partial, second, partial] },
    { maxCalls: 5 },
  ]) {
    const { calls, writes, checks } = await run(t, { ...opts, check: true })
    assert.equal(calls.length, opts.maxCalls ?? opts.answers.length + 1)
    assert.deepEqual(writes, [])
    assert.deepEqual(checks, [])
  }
})
