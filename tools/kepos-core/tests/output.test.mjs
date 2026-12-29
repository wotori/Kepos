// Real protocol and owner checks. Deliberately wrong exit-zero output is a
// separate failure from a crashed process. No personal files or models.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { harness } from '../../qwen-runner/kepos/harness.mjs'
import { bindCore, CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'
import { inspectOutput } from '../../qwen-runner/kepos/core-output.mjs'
import { supportsGameProbe, smoke } from '../../qwen-runner/kepos/smoke.mjs'

const create = 'Создай demo.py, который печатает сумму 20 и 22\nОжидаемый вывод: 42'
const run = 'Запусти demo.py\nExpected output: 42'
const ok = { status: 'ok', stdout: Buffer.from('42\n') }
const wrong = { status: 'ok', stdout: Buffer.from('private-output\n') }

async function exercise(question, verdicts, options = {}) {
  const events = [],
    checks = [],
    prompts = [],
    commits = []
  const file = {
    name: 'demo.py',
    source: options.creating ? null : 'print(40)\n',
    validate() {},
    commit(_, source) {
      commits.push(source)
      return { name: 'demo.py', version: 'a'.repeat(64) }
    },
  }
  const prepared = await harness({
    data: { question, model: 'fake' },
    rust: options.rust ?? true,
    previous: options.retry && { id: 'previous' },
    retry: options.retry,
    messages: [{ role: 'user', content: question }],
    agent: { mode: 'agent', strategy: options.strategy ?? 'repair', maxRepairs: 1, checkSeconds: 2 },
    files: {
      action() {
        return file
      },
    },
    emit: (e) => events.push(e),
    async generate(_, messages, _signal, emit, _limit, _meter, { properties }) {
      prompts.push(messages)
      if (properties.tool) return emit(JSON.stringify({ tool: properties.tool.enum[1] }))
      const n = checks.length ? 42 : 41
      emit(
        JSON.stringify(
          properties.source
            ? { source: 'print(' + n + ')\n' }
            : { action: 'replace_exact', start: 0, end: 0, old: checks.length ? '41' : '40', new: String(n) },
        ),
      )
    },
    async check(input) {
      checks.push(input)
      return verdicts ? verdicts[checks.length - 1] : smoke(input)
    },
  })
  assert.deepEqual(commits, [])
  const receipt = prepared.finish({ id: 'target', branch: 'root' })
  assert.doesNotMatch(JSON.stringify({ prompts, events, receipt }), /private-output/)
  assert.ok(checks.every((c) => c.probe === 'stdout' && !c.interactive))
  assert.equal(Boolean(prepared.publication), !!commits.length)
  return { checks, commits, events, receipt, prompts }
}

test('wrong output triggers one correction for a draft or an exact edit', async () => {
  for (const question of [create, 'Исправь demo.py\nОжидаемый вывод: 42']) {
    const result = await exercise(question, [wrong, ok], { creating: question === create })
    assert.equal(result.receipt.execution.check, 'passed', result.receipt.text)
    assert.deepEqual(result.commits, ['print(42)\n'])
    assert.equal(result.events.filter((e) => e.stage?.startsWith('Сверяю вывод')).length, 2)
    assert.match(JSON.stringify(result.prompts.at(-1)), /Вывод не совпал/)
    assert.match(result.receipt.text, /Вывод совпал/)
  }
})
test('running an existing file only reports the comparison', async () => {
  for (const sample of [ok, wrong]) {
    const result = await exercise(run, [sample])
    assert.equal(result.receipt.execution.check, sample === ok ? 'passed' : 'failed', result.receipt.text)
    assert.equal(result.checks.length, 1)
    assert.deepEqual(result.commits, [])
    assert.match(result.receipt.text, sample === ok ? /совпал/ : /не совпал/)
  }
})
test('no downgraded publication after mismatch, missing evidence, disabled sandbox or legacy host', async () => {
  for (const sample of [
    wrong,
    { status: 'ok' },
    { status: 'running' },
    { status: 'unavailable' },
    { status: 'ok', stdout: Buffer.of(255) },
  ]) {
    const result = await exercise(create, [sample], { creating: true, strategy: 'once' })
    assert.deepEqual(result.commits, [])
    assert.equal(result.receipt.execution.outcome, 'failed')
    assert.notEqual(result.receipt.execution.check, 'passed')
    assert.equal(result.checks.length, 1)
  }
  for (const [question, rust] of [
    [create, false],
    ['Создай demo.py без запуска\nОжидаемый вывод: 42', true],
    [run + '\nЗапусти other.py', true],
  ]) {
    const result = await exercise(question, [ok], { rust, creating: true })
    assert.deepEqual(result.checks, [])
    assert.deepEqual(result.commits, [])
    assert.deepEqual(result.prompts, [])
  }
})
test('a failed creation retains the required result on retry', async () => {
  const failed = await exercise(create, [wrong], { creating: true, strategy: 'once' })
  assert.match(failed.receipt.text, /не совпал/)
  const retry = failed.receipt.retry
  assert.equal(retry.expected, '42')
  const result = await exercise('Попробуй ещё раз', [wrong, wrong], { creating: true, retry })
  assert.equal(result.checks.length, 2, result.receipt.text)
  assert.deepEqual(result.commits, [])
  assert.match(result.receipt.text, /не совпал/)
})
test('no partial UTF-8, overlong output or spoofed positive verdicts', async () => {
  const signal = new AbortController().signal
  for (const bytes of [Buffer.of(255), Buffer.alloc(4097), Buffer.from('42\n\n'), Buffer.from('42 ')]) {
    assert.equal((await inspectOutput('42', bytes, signal)).status, 'failed')
  }
  const forged = bindCore(
    { withCore: (_, use) => use(async () => ({ type: 'output_matched' })) },
    inspectOutput,
  )
  await assert.rejects(forged('42', wrong.stdout, signal), CoreTransportError)
})
test(
  'sandbox measures a complete exit-zero response and discards results on error',
  { skip: !supportsGameProbe() },
  async () => {
    const result = await exercise(create, null, { creating: true })
    assert.equal(result.checks.length, 2, result.receipt.text)
    assert.deepEqual(result.commits, ['print(42)\n'])
    for (const [name, source] of [
      ['demo.js', 'console.log(42)'],
      ['demo.py', 'print(42)'],
    ]) {
      const check = await smoke({ name, source, probe: 'stdout' })
      assert.deepEqual(check, ok)
    }
    const failed = await smoke({
      name: 'demo.py',
      source: 'print(42)\nraise Exception("private-output")',
      probe: 'stdout',
    })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.stdout, undefined)
    assert.doesNotMatch(failed.detail, /private-output/)
  },
)
