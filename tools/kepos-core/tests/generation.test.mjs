// Compare the release binary with the existing JS state machine. Only the
// model, workspace and isolated launch check are fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candidate, harness } from '../../qwen-runner/kepos/harness.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'

const original = 'print("private-original")\n'
const complete = (source) => ({ raw: JSON.stringify({ source }), finishReason: 'stop' })
const cut = (source) => ({ raw: JSON.stringify({ source }).slice(0, -2), finishReason: 'length' })
const failed = { status: 'failed', detail: 'Строка 2. NameError: private-variable' }
const unavailable = { status: 'unavailable', detail: 'Проверка недоступна.' }
const ok = { status: 'ok', detail: 'Готово.' }

async function exercise(rust, { answers, edit, once, noRun, results = [], abortAt }) {
  const question = (edit ? 'Исправь' : 'Создай') + ' программу demo.py' + (noRun ? ' без запуска' : '')
  const data = { question, model: 'fake' }
  const intent = candidate(data)
  assert.equal(intent.operation, edit ? 'edit' : 'create')
  const events = [],
    inputs = [],
    checks = [],
    validated = [],
    commits = []
  const controller = new AbortController()
  const file = {
    name: 'demo.py',
    source: edit ? original : null,
    validate(source) {
      validated.push(source)
    },
    commit(_target, source) {
      commits.push(source)
      return { name: 'demo.py', version: '2' }
    },
  }
  const emit = (event) => events.push(event)
  const generate = async (_model, messages, _signal, chunk, _limit, _meter, { properties }) => {
    if (properties.tool) return chunk(JSON.stringify({ tool: intent.operation }))
    const { source, checkpoint, diagnostic } = JSON.parse(messages.at(-1).content)
    inputs.push({ source, checkpoint, hasDiagnostic: Boolean(diagnostic), fullFile: !!properties.source })
    const { raw, finishReason } = answers[inputs.length - 1]
    chunk(raw.slice(0, 5))
    chunk(raw.slice(5))
    if (abortAt === inputs.length) controller.abort()
    return { finishReason }
  }
  const budget = taskBudget({ model: data.model, generate, signal: controller.signal, emit })
  const task = harness({
    rust,
    data,
    intent,
    emit,
    budget,
    files: { action: () => file },
    messages: [{ role: 'user', content: question }],
    agent: { strategy: once ? 'once' : 'repair', maxRepairs: 1, checkSeconds: 1 },
    check: async ({ source }) => {
      checks.push(source)
      return results[checks.length - 1] ?? ok
    },
  })
  let receipt
  if (abortAt) await assert.rejects(task, { name: 'AbortError' })
  else {
    const prepared = await task
    assert.deepEqual(commits, [])
    receipt = prepared.finish({ id: 'target', branch: 'root' })
    assert.equal(prepared.publication?.after, commits[0])
    if (commits.length) assert.equal(prepared.publication.before, file.source)
  }
  assert.doesNotMatch(JSON.stringify({ events, receipt }), /private-|print\(|UNFINISHED/)
  const { calls, parts, repairs } = budget.snapshot()
  assert.equal(calls, answers.length + 1)
  assert.equal(inputs.length, answers.length)
  assert.ok(inputs.every((input) => input.fullFile))
  assert.equal(events.filter((e) => e.stage?.startsWith('Rust ·')).length, rust ? answers.length : 0)
  return { calls, parts, repairs, inputs, validated, checks, commits, execution: receipt?.execution }
}

function parity(name, options, verify) {
  test(name, async (t) => {
    const baseline = await exercise(false, options)
    verify(baseline)
    await t.test('Rust parity', async () => assert.deepEqual(await exercise(true, options), baseline))
  })
}

const first = 'def seconds():\n    return 42\n' + '# private-row\n'.repeat(175)
const second = 'label = "время 🌱"\n'
const last = 'print(label, seconds())\n'
const parts = [cut(first + 'UNFINISHED'), cut(second + 'UNFINISHED'), complete(last)]
const repeated = 'label = "' + '🌱'.repeat(47) + '"\n'
parity('three parts yield one complete, verified file', { answers: parts }, (run) => {
  assert.deepEqual(run.commits, [first + second + last])
  assert.deepEqual(run.checks, run.commits)
  assert.equal(run.execution.outcome, 'completed')
  assert.equal(run.execution.check, 'passed')
  const { checkpoint } = run.inputs[1]
  assert.match(checkpoint.outline, /def seconds/)
  assert.ok(checkpoint.tail.length <= 2000)
  assert.ok(run.inputs[2].checkpoint.tail.endsWith(second))
  assert.equal(run.inputs[2].checkpoint.remainingCharacters, 16384 - first.length - second.length)
  assert.doesNotMatch(JSON.stringify(run.inputs), /UNFINISHED/)
})

for (const [name, options] of [
  ['part limit', { answers: ['a', 'b', 'c', 'd'].map((x) => cut(x + ' = 1\n')) }],
  [
    'repeat detection uses UTF-16',
    { answers: [cut(repeated + 'other = 1\n'), complete(repeated + 'other = 2\n')] },
  ],
  ['once forbids continuation', { once: true, answers: [cut(second)] }],
  ['once rejects invalid output', { once: true, answers: [{ raw: '{"source":17}', finishReason: 'stop' }] }],
  ['abort during continuation', { answers: [cut(second), complete(last)], abortAt: 2 }],
]) {
  parity(name, options, (run) => {
    assert.deepEqual(run.validated, [])
    assert.deepEqual(run.checks, [])
    assert.deepEqual(run.commits, [])
    if (!options.abortAt) assert.equal(run.execution.outcome, 'failed')
  })
}

parity(
  'an invalid retry is not marked as tested',
  { answers: [complete('a = b'), { raw: '{"source":17}', finishReason: 'stop' }], results: [failed] },
  (run) => {
    assert.deepEqual(run.checks, ['a = b'])
    assert.deepEqual(run.commits, [])
    assert.equal(run.execution.outcome, 'failed')
    assert.equal(run.execution.check, undefined)
  },
)

parity(
  'malformed continuation discards its prefix and charges one retry',
  {
    answers: [
      cut(second),
      { raw: '{"source":"untrusted","path":"other.py"}', finishReason: 'stop' },
      complete('print(42)'),
    ],
  },
  (run) => {
    assert.equal(run.inputs[1].checkpoint.tail, second)
    assert.equal(run.inputs[2].checkpoint, undefined)
    assert.equal(run.repairs, 1)
    assert.deepEqual(run.validated, ['print(42)'])
    assert.deepEqual(run.commits, run.validated)
  },
)

parity(
  'repair receives the last assembled draft and continues from its own checkpoint',
  {
    answers: [cut('a = 1\npri'), complete('print(b)'), cut('b = 2\npri'), complete('print(b)')],
    results: [failed, ok],
  },
  (run) => {
    assert.deepEqual(run.checks, ['a = 1\nprint(b)', 'b = 2\nprint(b)'])
    assert.deepEqual(run.commits, [run.checks[1]])
    assert.equal(run.repairs, 1)
    assert.equal(run.execution.check, 'passed')
    assert.equal(run.inputs[2].source, run.checks[0])
    assert.equal(run.inputs[2].checkpoint, undefined)
    assert.equal(run.inputs[3].source, run.checks[0])
    assert.ok(run.inputs[3].hasDiagnostic)
    assert.equal(run.inputs[3].checkpoint.tail, 'b = 2\n')
  },
)

for (const edit of [false, true]) {
  const operation = edit ? 'edit' : 'create'
  const once = { edit, once: true, answers: [complete(last)] }
  parity(operation + ' once validates without launching', { ...once, noRun: true }, (run) => {
    assert.equal(run.inputs[0].source, edit ? original : undefined)
    assert.deepEqual(run.validated, [last])
    assert.deepEqual(run.checks, [])
    assert.deepEqual(run.commits, [last])
    assert.equal(run.execution.check, 'skipped')
  })
  parity(operation + ' once with an unavailable sandbox', { ...once, results: [unavailable] }, (run) => {
    assert.deepEqual(run.checks, [last])
    assert.deepEqual(run.commits, edit ? [] : [last])
    assert.equal(run.execution.check, 'unavailable')
    assert.equal(run.execution.outcome, edit ? 'failed' : 'completed')
  })
}
