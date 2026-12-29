// Compare every model-visible field on the old and native paths. The actual
// generation state machine runs, but none of these tests needs a model or disk.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { harness, generateSource } from '../../qwen-runner/kepos/harness.mjs'
import { createCoreHost, bindCore } from '../../qwen-runner/kepos/core-transport.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'

const history = [
  { role: 'user', content: 'private-history' },
  { role: 'assistant', content: 'earlier' },
]
const agent = { strategy: 'repair', maxRepairs: 1, checkSeconds: 1 }
function host(t, intercept = (_event, reply) => reply) {
  const core = createCoreHost()
  t.after(() => core.stop())
  return {
    withCore: (signal, use) =>
      core.withCore(signal, (send, life) => use(async (event) => intercept(event, await send(event)), life)),
  }
}

async function member(rust, draftProfile, request, diagnostic) {
  const calls = []
  const budget = taskBudget({
    model: 'fake',
    generate: async (_, messages, _signal, emit, limit, _meter, schema) => {
      calls.push({ messages, limit, schema })
      if (calls.length === 1) {
        emit('{"source":"x=1\\nunfinished')
        return { finishReason: 'length' }
      }
      emit('{"source":"print(x)\\n"}')
    },
  })
  const result = await generateSource({
    rust,
    budget,
    history,
    name: 'private.py',
    source: 'old-private',
    diagnostic,
    agent: { ...agent, draftProfile },
    request,
  })
  assert.equal(result, 'x=1\nprint(x)\n')
  return calls
}

test('classic whole-file and checkpoint instructions and inputs are byte-identical across hosts', async (t) => {
  const native = bindCore(host(t), member)
  for (const request of ['Сделай пример private-task', 'Покажи curses private-task']) {
    for (const diagnostic of [undefined, 'private-diagnostic']) {
      const baseline = await member(false, undefined, request, diagnostic)
      const actual = await native(true, 'classic-v1', request, diagnostic)
      assert.deepEqual(actual, baseline)
      assert.equal(actual[0].messages.length, 4)
      assert.equal(actual[1].messages.length, 2)
      assert.doesNotMatch(actual[1].messages[0].content, /private|unfinished/)
    }
  }
})

test('shorter profile preserves the task, diagnostic, checkpoint, tool and output budgets', async (t) => {
  const events = []
  const native = bindCore(
    host(t, (event, reply) => {
      events.push(event)
      return reply
    }),
    member,
  )
  const base = await native(true, undefined, 'private-task', 'private-diagnostic')
  const compact = await native(true, 'compact-v1', 'private-task', 'private-diagnostic')
  for (const [index, call] of compact.entries()) {
    const older = base[index]
    const messages = call.messages
    assert.deepEqual(call.schema, older.schema)
    assert.equal(call.limit, older.limit)
    assert.deepEqual(messages.slice(1, -1), older.messages.slice(1, -1))
    assert.ok(messages[0].content.length < older.messages[0].content.length)
    assert.doesNotMatch(messages[0].content, /терминальной анимации|private/)
    const input = JSON.parse(messages.at(-1).content)
    assert.equal(Object.keys(input).at(-1), 'request')
    assert.deepEqual(input, JSON.parse(older.messages.at(-1).content))
  }
  assert.doesNotMatch(JSON.stringify(events), /private-/)
  assert.deepEqual(
    events.filter((e) => e.type === 'generate_guided').map((e) => e.profile),
    ['classic-v1', 'compact-v1'],
  )
})

async function route(rust, question, preview, extra = {}) {
  const calls = [],
    writes = []
  const data = { question, model: 'fake' }
  const task = await harness({
    rust,
    data,
    preview,
    agent,
    messages: [{ role: 'system', content: 'other' }, ...history, { role: 'user', content: question }],
    files: {
      action: () => {
        writes.push('open')
        throw Error('unexpected access')
      },
    },
    emit() {},
    async generate(_, messages, _signal, emit, limit, _meter, schema) {
      calls.push({ messages, schema, limit })
      emit('{"tool":"chat"}')
    },
    ...extra,
  })
  const { execution } = task.finish({ id: 'target', branch: 'root' })
  assert.notEqual(execution.outcome, 'completed')
  assert.deepEqual(writes, [])
  return calls
}

test('native router matches legacy scope including preview, recovery, diagnostics and no-run', async (t) => {
  const native = bindCore(host(t), route)
  for (const [question, extra] of [
    ['Создай программу demo.py без запуска'],
    ['Исправь demo.py'],
    ['Запусти demo.py'],
    ['Перечисли файлы в этой ветке'],
    [
      '$ python3 demo.py\nTraceback (most recent call last):\n  File "demo.py", line 2, in main\n    f()\nTypeError: missing argument\nИсправь и добавь паузу, не запускай',
    ],
    [
      'Попробуй ещё раз',
      { previous: { id: 'old' }, retry: { operation: 'create', name: 'demo.py', run: false } },
    ],
  ]) {
    for (const preview of [true, false]) {
      const baseline = await route(false, question, preview, extra)
      assert.equal(baseline.length, 1, question)
      assert.deepEqual(await native(true, question, preview, extra), baseline)
      assert.doesNotMatch(baseline[0].messages[0].content, /demo\.py|private-history/)
    }
  }
})

test('only Rust can route conditional repair and its router is still restricted to edit or chat', async (t) => {
  const task = 'Запусти demo.py, если будет ошибка — исправь её'
  assert.deepEqual(await route(false, task, false), [])
  const [call] = await bindCore(host(t), route)(true, task, true)
  assert.deepEqual(call.schema.properties.tool.enum, ['chat', 'edit'])
  assert.match(call.messages[0].content, /только при ошибке/)
  assert.equal(call.limit, 128)
})

test('a forged route schema, plan or cost cannot trigger inference', async (t) => {
  for (const change of [
    (r) => r.properties.tool.enum.push('run'),
    (r) => r.limit++,
    (r) => (r.properties.plan = { type: 'string' }),
  ]) {
    const native = bindCore(
      host(t, (event, reply) => {
        if (event.type === 'route_prompt') change(reply)
        return reply
      }),
      route,
    )
    assert.deepEqual(await native(true, 'Создай скрипт demo.py', false), [])
  }
})

test('a forged continuation cannot replay history or change prompt profile', async (t) => {
  for (const change of [
    (g) => (g.include_history = true),
    (g) => (g.profile = 'classic-v1'),
    (g) => (g.properties.command = { type: 'string' }),
  ]) {
    const native = bindCore(
      host(t, (_event, reply) => {
        if (reply.type === 'draft' && reply.part === 2) change(reply.guide)
        return reply
      }),
      member,
    )
    await assert.rejects(native(true, 'compact-v1', 'private-task'), /ядром Kepos/)
  }
})
