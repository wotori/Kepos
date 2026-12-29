// Real Rust edit session and task budget. Only the model, file and launch
// are synthetic, so a search cannot accidentally touch a local workspace.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candidate, harness } from '../../qwen-runner/kepos/harness.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'
import { bindCore, createCoreHost } from '../../qwen-runner/kepos/core-transport.mjs'

const marker = 'Метка[🌱]'
const line = 'caption = "' + marker + ' private-value"'
const original =
  'head = "private-head"\n' +
  'pass\n'.repeat(128) +
  line +
  '\n' +
  'pass\n'.repeat(100) +
  'tail = "private-tail"\n'
const find = (old, start = 0) => ({ action: 'find_text', old, start, end: 0, new: '' })
const patch = { action: 'replace_exact', old: 'private-value', new: 'готово', start: 0, end: 0 }

async function exercise(steps, maxCalls = 6) {
  const data = { question: 'Обнови подпись в demo.py', model: 'fake' }
  const events = [],
    prompts = [],
    checks = [],
    commits = []
  const emit = (event) => events.push(event)
  async function generate(_model, messages, _signal, chunk, _limit, _meter, { properties }) {
    if (properties.tool) return chunk(JSON.stringify({ tool: 'edit' }))
    const step = steps[prompts.length]
    prompts.push({ input: JSON.parse(messages.at(-1).content), actions: properties.action.enum })
    chunk(JSON.stringify(step ?? { action: 'stop', old: '', new: '', start: 0, end: 0 }))
  }
  const budget = taskBudget({ model: data.model, generate, emit, maxCalls })
  const file = {
    name: 'demo.py',
    source: original,
    validate() {},
    commit(_target, source) {
      commits.push(source)
      return { name: 'demo.py', version: 'b'.repeat(64) }
    },
  }
  const task = await harness({
    rust: true,
    data,
    intent: candidate(data),
    files: { action: () => file },
    budget,
    emit,
    agent: { mode: 'agent', strategy: 'repair', maxRepairs: 1, checkSeconds: 1 },
    messages: [{ role: 'user', content: data.question }],
    check: async ({ source }) => {
      checks.push(source)
      return { status: 'ok', detail: 'Проверено.' }
    },
  })
  assert.deepEqual(commits, [])
  const receipt = task.finish({ id: 'target', branch: 'root' })
  assert.doesNotMatch(JSON.stringify({ events, receipt }), /private-|caption =/)
  if (prompts.length) assert.ok(prompts[0].actions.includes('find_text'))
  assert.equal(budget.snapshot().calls, 1 + prompts.length)
  assert.equal(budget.snapshot().repairs, 0)
  return { inputs: prompts.map((p) => p.input), checks, commits, receipt, publication: task.publication }
}

test('find_text focuses a hidden literal on line 130 without modifying the revision', async () => {
  const { inputs, checks, commits, receipt, publication } = await exercise([find(marker), patch])
  assert.deepEqual(
    inputs.map((input) => input.revision),
    [0, 0],
  )
  const [first, found] = inputs
  assert.ok(first.window.end < 130)
  assert.ok(!JSON.stringify(first).includes(marker))
  const { start, end, text } = found.window
  assert.ok(start <= 130 && end >= 130 && end - start < 80)
  assert.ok(text.length <= 4096)
  assert.equal(text.split('\n')[130 - start], line)
  assert.doesNotMatch(JSON.stringify(found), /private-head|private-tail/)
  const updated = original.replace(patch.old, patch.new)
  assert.deepEqual(checks, [updated])
  assert.deepEqual(commits, [updated])
  assert.deepEqual(publication, { name: 'demo.py', before: original, after: updated })
  assert.deepEqual(receipt.execution, {
    mode: 'agent',
    operation: 'edit',
    outcome: 'completed',
    check: 'passed',
  })
})

test('repeating a miss stops before a third step without revealing or running new source', async () => {
  const miss = find('private-missing')
  const run = await exercise([miss, miss, patch])
  assert.equal(run.inputs.length, 2)
  assert.equal(run.inputs[1].issue, 'not_found')
  assert.deepEqual(run.inputs[1].window, run.inputs[0].window)
  assert.equal(run.receipt.execution.outcome, 'failed')
  assert.deepEqual([run.checks, run.commits, run.publication], [[], [], undefined])
})

test('routing and search consume the same two-call budget before an edit can be requested', async () => {
  const run = await exercise([find(marker, 130), patch], 2)
  assert.equal(run.inputs.length, 1)
  assert.equal(run.receipt.execution.outcome, 'failed')
  assert.match(run.receipt.text, /лимит вызовов модели/iu)
  assert.deepEqual([run.checks, run.commits, run.publication], [[], [], undefined])
})

test('invalid catalog metadata cannot promote a read to a verified write', async (t) => {
  const core = createCoreHost()
  t.after(() => core.stop())
  for (const corrupt of [
    (catalog) => {
      catalog.version++
    },
    (catalog) => {
      catalog.scope = 'filesystem'
    },
    (catalog) => {
      catalog.input.required.push('path')
    },
    (catalog) => {
      catalog.skills.find((item) => item.id === 'find_text').success = 'verify'
    },
  ]) {
    let seen = false
    const host = {
      withCore: (signal, use) =>
        core.withCore(signal, (send, lifetime) =>
          use(async (event) => {
            const reply = await send(event)
            if (reply.type === 'skill_catalog') {
              seen = true
              corrupt(reply)
            }
            return reply
          }, lifetime),
        ),
    }
    const run = await bindCore(host, exercise)([find(marker), patch])
    assert.ok(seen)
    assert.deepEqual([run.inputs, run.checks, run.commits, run.publication], [[], [], [], undefined])
    assert.equal(run.receipt.execution.outcome, 'failed')
  }
})
