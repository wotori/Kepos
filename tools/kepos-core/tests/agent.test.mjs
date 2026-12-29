// Release binary + real harness and host budget. Inference and execution are
// deterministic fixtures. No dependency on personal files or installed models.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candidate, harness } from '../../qwen-runner/kepos/harness.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'
import { FileError } from '../../qwen-runner/kepos/workspace.mjs'

const change = (old, value, action = 'replace_exact') => ({ action, old, new: value, start: 0, end: 0 })
const read = (start, end) => ({ action: 'read_range', old: '', new: '', start, end })
const success = { status: 'ok', detail: 'Проверено.' }
const failure = { status: 'failed', detail: 'Строка 2. TypeError: private_value' }
const first = 'name = "private_value"\nprint(0)\n'
const question = 'Добавь число в demo.py и скажи, как запустить'

async function run(steps, options = {}) {
  const events = [],
    prompts = [],
    checks = [],
    commits = []
  const controller = new AbortController()
  const data = { question: options.question ?? question, model: 'fake' }
  const fixture = {
    name: 'demo.py',
    source: options.source ?? first,
    validate(text) {
      if (text.includes('invalid_text')) throw new FileError('Ошибка синтаксиса.')
    },
    commit(_target, text) {
      commits.push(text)
      return { name: 'demo.py', version: '2', command: 'python3 demo.py' }
    },
  }
  const emit = (event) => events.push(event)
  const signal = controller.signal
  const generate = async (_model, messages, _signal, chunk, _limit, _meter, schema) => {
    const prompt = messages.at(-1).content
    if (schema.properties.tool) {
      if (data.question === question) assert.equal(prompt, 'Добавь число в demo.py')
      chunk(JSON.stringify({ tool: 'edit' }))
      return
    }
    assert.ok(schema.properties.action)
    prompts.push(JSON.parse(prompt))
    assert.ok(steps.length)
    chunk(JSON.stringify(steps.shift()))
    if (options.abort) controller.abort()
    return { finishReason: options.length ? 'length' : 'stop' }
  }
  const budget = taskBudget({ model: data.model, generate, signal, emit, maxCalls: options.maxCalls })
  const task = await harness({
    rust: true,
    data,
    intent: candidate(data),
    files: { action: () => fixture },
    messages: [{ role: 'user', content: data.question }],
    emit,
    budget,
    check: async ({ source }) => {
      checks.push(source)
      return options.checks?.shift() ?? success
    },
  })
  assert.equal(commits.length, 0)
  const receipt = task.finish({ id: 'target', branch: 'root' })
  assert.doesNotMatch(JSON.stringify({ events, receipt }), /private_value|print\(|invalid_text/)
  assert.equal(task.publication?.after, commits[0])
  if (commits.length) assert.equal(task.publication.before, fixture.source)
  return { receipt, events, prompts, checks, commits, budget: budget.snapshot() }
}

test('failed verification repairs the existing draft and publishes once', async () => {
  const result = await run([change('print(0)', 'print(1)'), change('print(1)', 'print(2)')], {
    checks: [failure, success],
  })
  assert.deepEqual(result.commits, [first.replace('0', '2')])
  assert.deepEqual(result.checks, [first.replace('0', '1'), ...result.commits])
  assert.equal(result.prompts[1].window.text, result.checks[0])
  assert.equal(result.prompts[1].diagnostic, failure.detail)
  assert.equal(result.budget.calls, 3)
  assert.equal(result.budget.repairs, 1)
  assert.equal(result.receipt.execution.check, 'passed')
  assert.equal(result.receipt.activeFile.command, 'python3 demo.py')
})

test('an ambiguous anchor can be narrowed without running an intermediate file', async () => {
  const result = await run([change('0', '1'), change('x=0', 'x=1', 'replace_more'), change('y=0', 'y=1')], {
    source: 'x=0\ny=0\n',
    question: 'Исправь demo.py, не запускай',
  })
  assert.equal(result.prompts[1].issue, 'ambiguous_match')
  assert.deepEqual(result.commits, ['x=1\ny=1\n'])
  assert.deepEqual(result.checks, [])
  assert.equal(result.receipt.execution.check, 'skipped')
})

test('host validation cannot be skipped by a no-launch request', async () => {
  const result = await run([change('0', 'invalid_text'), change('invalid_text', '5')], {
    question: 'Исправь demo.py, не запускай',
  })
  assert.equal(result.prompts[1].diagnostic, 'Ошибка синтаксиса.')
  assert.deepEqual(result.commits, [first.replace('0', '5')])
  assert.deepEqual(result.checks, [])
})

test('bounded calls, no progress, validation and protocol failures never publish', async () => {
  const patch = change('0', '1')
  for (const [steps, options] of [
    [[read(1, 2)], { maxCalls: 2 }],
    [[read(1, 2), read(1, 2)]],
    [[patch], { length: true }],
    [[{ ...patch, action: 'checked' }]],
    [[{ ...patch, path: 'other.py' }]],
    [[{ ...patch, end: -1 }]],
    [[{ ...patch, old: '\ud800' }]],
    [[patch], { checks: [{ status: 'unavailable' }] }],
    [[patch, change('1', '2')], { checks: [failure, failure] }],
    [[change('0', '1', 'stop')]],
  ]) {
    const result = await run(steps, options)
    assert.equal(result.receipt.execution.outcome, 'failed')
    assert.deepEqual(result.commits, [])
  }
})

test('cancellation while the model is producing a step aborts the transaction', async () => {
  await assert.rejects(run([change('0', '1')], { abort: true }), { name: 'AbortError' })
})
