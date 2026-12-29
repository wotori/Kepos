// Exercise the real owner policy and admission protocol. The model, files
// and sandbox are fixtures, and a requested launch never starts a program.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { candidate, harness } from '../../qwen-runner/kepos/harness.mjs'
import { conversationRepository } from '../../qwen-runner/kepos/repository.mjs'
import { modelRuntime } from '../../qwen-runner/kepos/runtime.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'
import { FileError } from '../../qwen-runner/kepos/workspace.mjs'

const activeFile = { name: 'demo.py', version: 'a'.repeat(64) }
const source = 'print("private-source")'
const agent = { mode: 'agent', strategy: 'repair', maxRepairs: 2, checkSeconds: 2 }
const list = 'Покажи файлы этой ветки'
const history = Array.from({ length: 5 }, (_, i) => [
  { role: 'user', content: 'private-question-' + i },
  { role: 'assistant', content: 'private-answer-' + i },
]).flat()

async function dispatch(question, options = {}) {
  const data = { question, id: 'chat', branch: 'fork', model: 'fake', activeFile: options.activeFile }
  const intent = candidate(data, undefined, options.retry)
  const events = [],
    calls = [],
    accesses = [],
    checks = [],
    commits = []
  const emit = (event) => events.push(event)
  const generate = async (_model, messages, signal, chunk, limit, meter, { properties }) => {
    const call = { limit, messages, tools: properties.tool?.enum }
    calls.push(call)
    // Drop complete history pairs, then fit the final task on this same session.
    const window = await meter.reserve(messages, 1024, limit, (rows) => (rows.length > 2 ? 1020 : 20), signal)
    call.omitted = window.omitted
    meter.context({ input: window.input, output: 0, limit: window.limit, estimated: false })
    const result = properties.tool
      ? (options.route ?? { tool: intent.operation })
      : { source: options.draft ?? source }
    chunk(JSON.stringify(result))
    return { finishReason: 'stop', usage: { input: window.input, output: 12, estimated: false } }
  }
  const budget = taskBudget({ model: data.model, generate, emit, maxOutput: 96 })
  const files = {
    authorize() {
      if (options.denied) throw new FileError('Доступ запрещён.')
    },
    request(input) {
      accesses.push(input)
      return { names: ['demo.py', 'second.txt'] }
    },
    action(_data, action) {
      accesses.push(action.operation)
      return {
        name: activeFile.name,
        source: action.operation === 'create' ? null : source,
        validate() {},
        commit(_target, text) {
          commits.push(text)
          return activeFile
        },
      }
    },
  }
  const prepared = await harness({
    rust: true,
    data,
    previous: options.retry ? { id: 'previous' } : undefined,
    retry: options.retry,
    files,
    budget,
    emit,
    agent: options.agent ?? agent,
    messages: [{ role: 'system', content: 'system' }, ...history, { role: 'user', content: question }],
    check: async ({ source, checkSeconds }) => {
      checks.push({ source, checkSeconds })
      return { status: 'failed', detail: 'Строка 1. TypeError: private-source' }
    },
  })
  assert.deepEqual(commits, [])
  const receipt = prepared.finish({ id: data.id, branch: data.branch })
  assert.equal(prepared.publication?.after, commits[0])
  assert.doesNotMatch(JSON.stringify({ events, receipt }), /private-|print\(/)
  assert.equal(budget.snapshot().calls, calls.length)
  assert.ok(
    calls.every((call) => Number.isSafeInteger(call.omitted)),
    'provider reserved every window',
  )
  return { receipt, calls, checks, accesses, commits }
}

test('a chat request stays text-only and a host without file capabilities cannot dispatch', async () => {
  const chats = conversationRepository({ transaction: (_write, run) => run(), save() {} }, randomUUID)
  const events = [],
    schemas = []
  async function generate(_model, _messages, _signal, chunk, _limit, _meter, schema) {
    schemas.push(schema)
    chunk('Текстовый ответ')
  }
  const input = {
    protocol: 1,
    requestId: randomUUID(),
    id: '',
    branch: 'root',
    question: 'Запусти demo.py',
    model: 'fake',
    thinking: false,
  }
  const send = (files, selection) =>
    modelRuntime({ rust: true, chats, files, generate }).foreground(
      '/turn',
      { ...input, selection },
      new AbortController().signal,
      () => (event) => events.push(event),
    )
  assert.equal((await send(undefined, agent)).status, 403)
  const forbidden = new Proxy({}, { get: () => assert.fail('unexpected file access') })
  assert.equal((await send(forbidden, { mode: 'chat' })).streamed, true)
  assert.deepEqual(schemas, [undefined])
  assert.deepEqual(events.at(-1).execution, { mode: 'chat', outcome: 'completed' })
})

test('advice, target conflicts and host denials stop before inference or file lookup', async () => {
  for (const [question, options] of [
    ['Как создать программу demo.py?', {}],
    ['Запусти other.py', { activeFile }],
    [list, { activeFile }],
    ['Запусти demo.py', { denied: true }],
  ]) {
    const run = await dispatch(question, options)
    assert.equal(run.receipt.execution.outcome, 'needs_input')
    assert.deepEqual([run.calls, run.accesses, run.checks, run.commits], [[], [], [], []])
  }
})

test('the model can decline a list request but cannot promote it to a launch or redirect its path', async () => {
  for (const route of [{ tool: 'chat' }, { tool: 'run' }, { tool: 'list', path: 'other.py' }]) {
    const run = await dispatch(list, { route })
    assert.equal(run.calls.length, 1)
    assert.deepEqual(run.calls[0].tools, ['chat', 'list'])
    assert.equal(run.receipt.execution.outcome, route.tool === 'chat' ? 'needs_input' : 'failed')
    assert.deepEqual([run.accesses, run.checks, run.commits], [[], [], []])
  }
})

test('list exposes branch names only and run checks the existing source once without repairing it', async () => {
  const listed = await dispatch(list)
  assert.deepEqual(listed.accesses, [{ action: 'list', id: 'chat', branch: 'fork' }])
  assert.match(listed.receipt.text, /second\.txt/)
  assert.deepEqual(listed.checks, [])
  const ran = await dispatch('Запусти его', { activeFile })
  assert.deepEqual(ran.accesses, ['run'])
  assert.deepEqual(ran.checks, [{ source, checkSeconds: 2 }])
  assert.deepEqual(ran.receipt.execution, {
    mode: 'agent',
    operation: 'run',
    outcome: 'failed',
    check: 'failed',
  })
  for (const run of [listed, ran]) {
    assert.equal(run.calls.length, 1)
    assert.equal(run.calls[0].messages.length, 2)
    assert.deepEqual(run.commits, [])
  }
})

test('retry preserves a forbidden launch and uses the same budget for routing and generation', async () => {
  const retry = { name: activeFile.name, operation: 'create', explicit: true, run: false }
  const run = await dispatch('Повтори', { retry })
  assert.deepEqual(run.accesses, ['create'])
  assert.deepEqual(
    run.calls.map((c) => c.limit),
    [64, 84],
  )
  assert.deepEqual(
    run.calls.map((c) => c.omitted),
    [0, 3],
  )
  assert.deepEqual(run.calls[1].messages.slice(1, -1), history.slice(-6))
  assert.deepEqual(run.checks, [])
  assert.deepEqual(run.commits, [source])
  assert.equal(run.receipt.execution.check, 'skipped')
})

test('a traceback edit passes the diagnostic to the draft only, without the terminal or prior turns', async () => {
  const instruction = 'Исправь и добавь паузу, не запускай'
  const question = [
    '$ python3 demo.py',
    'Traceback (most recent call last):',
    '  File "demo.py", line 7, in main',
    '    screen.refresh()',
    'TypeError: refresh() takes 0 positional arguments but 1 was given',
    instruction,
  ].join('\n')
  const draft = 'print("fixed")'
  const run = await dispatch(question, { activeFile, agent: { ...agent, strategy: 'once' }, draft })
  assert.deepEqual(run.accesses, ['edit'])
  assert.deepEqual(
    run.calls.map((c) => c.messages.length),
    [2, 2],
  )
  assert.equal(run.calls[0].messages.at(-1).content, instruction)
  const prompt = run.calls[1].messages.at(-1).content
  assert.match(prompt, /TypeError: refresh/)
  assert.doesNotMatch(prompt, /python3 demo|Traceback \(most|private-question|private-answer/)
  assert.deepEqual(run.checks, [])
  assert.deepEqual(run.commits, [draft])
})

test('a follow-up can revoke launch permission without changing the failed destination', async () => {
  const retry = { name: activeFile.name, operation: 'create', explicit: true, run: true }
  for (const question of [
    'Повтори без запуска',
    'Попробуй ещё раз, но не запускай',
    'Try again without running',
    'Доработай программу без запуска и дай команду запуска',
  ]) {
    const result = await dispatch(question, { retry })
    assert.deepEqual(result.accesses, ['create'])
    assert.deepEqual(result.commits, [source])
    assert.equal(result.receipt.execution.check, 'skipped')
    assert.deepEqual(result.checks, [])
    assert.equal(JSON.parse(result.calls.at(-1).messages.at(-1).content).file, activeFile.name)
  }
  for (const question of [
    '«Повтори без запуска»',
    'Повтори и запусти other.py',
    'Повтори без запуска; запусти',
    'Как повторить ещё раз?',
  ]) {
    const result = await dispatch(question, { retry })
    assert.equal(result.receipt.execution.outcome, 'needs_input')
    assert.deepEqual([result.accesses, result.calls, result.checks, result.commits], [[], [], [], []])
  }
})
