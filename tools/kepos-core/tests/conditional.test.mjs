// Real owner admission, Rust task policy and edit/generation engines. Neither
// the synthetic program nor a model is started by these checks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../../qwen-runner/history.mjs'
import { bindCore, createCoreHost } from '../../qwen-runner/kepos/core-transport.mjs'
import { candidate, harness } from '../../qwen-runner/kepos/harness.mjs'
import { FileError, workspace } from '../../qwen-runner/kepos/workspace.mjs'

const question = 'Запусти demo.py, если будет ошибка — исправь её'
const original = 'name = "private-source"\nprint(name + 1)\n'
const patch = { action: 'replace_exact', start: 0, end: 0, old: 'name + 1', new: 'name + "!"' }
const fixed = original.replace(patch.old, patch.new)
const ok = { status: 'ok', detail: 'Проверено.' }
const failed = { status: 'failed', exitCode: 1, detail: 'Строка 2. TypeError: private-source' }
const unavailable = { status: 'unavailable', detail: 'Проверка недоступна.' }

async function exercise(verdicts, options = {}) {
  const data = { question: options.question ?? question, model: 'fake', activeFile: options.activeFile }
  const trace = [],
    routes = [],
    drafts = [],
    checks = [],
    accesses = [],
    events = [],
    commits = []
  const file = {
    name: 'demo.py',
    source: original,
    validate() {},
    commit(_target, source) {
      commits.push(source)
      return { name: 'demo.py', version: 'b'.repeat(64), command: 'python3 demo.py' }
    },
  }
  const prepared = await harness({
    data,
    previous: options.retry ? { id: 'previous' } : undefined,
    retry: options.retry,
    rust: options.rust ?? true,
    messages: [{ role: 'user', content: data.question }],
    agent: { mode: 'agent', strategy: options.strategy ?? 'repair', maxRepairs: 1, checkSeconds: 2 },
    files: {
      action(_data, intent) {
        accesses.push([intent.operation, intent.name])
        if (options.missing) throw new FileError('Файл не найден.')
        return file
      },
    },
    emit: (event) => events.push(event),
    async generate(_model, messages, _signal, chunk, _limit, _meter, { properties }) {
      if (properties.tool) {
        trace.push('route')
        routes.push({ tools: properties.tool.enum, messages })
        chunk(JSON.stringify(options.route ?? { tool: 'edit' }))
      } else {
        trace.push(properties.action ? 'patch' : 'generate')
        drafts.push(JSON.parse(messages.at(-1).content))
        chunk(JSON.stringify(options.draft ?? (properties.action ? patch : { source: fixed })))
      }
    },
    async check({ source }) {
      trace.push('check')
      checks.push(source)
      return verdicts[checks.length - 1]
    },
  })
  assert.deepEqual(commits, [])
  const receipt = prepared.finish({ id: 'target', branch: 'root' })
  assert.doesNotMatch(JSON.stringify({ events, routes, receipt }), /private-|print\(|name = |name \+/)
  if (commits.length) {
    assert.deepEqual(commits, [fixed])
    assert.deepEqual(prepared.publication, { name: file.name, before: original, after: fixed })
  } else assert.equal(prepared.publication, undefined)
  const stages = events.filter((event) => event.stage).map((event) => event.stage)
  return { receipt, execution: receipt.execution, stages, routes, trace, drafts, checks, accesses, commits }
}

test('a healthy or still-running program and an unavailable check never trigger a draft', async () => {
  for (const result of [ok, { status: 'running', detail: 'Запущено.' }, unavailable]) {
    const run = await exercise([result])
    assert.deepEqual(run.routes[0].tools, ['chat', 'edit'])
    assert.deepEqual(run.trace, ['route', 'check'])
    assert.deepEqual(run.checks, [original])
    assert.deepEqual(run.commits, [])
    const passed = result !== unavailable
    assert.deepEqual(run.execution, {
      mode: 'agent',
      operation: 'run',
      outcome: passed ? 'completed' : 'failed',
      check: passed ? 'passed' : 'unavailable',
    })
    if (passed) assert.match(run.receipt.text, /без изменений|не потребовалось/iu)
    assert.ok(run.stages.some((stage) => /провер|запуск/iu.test(stage) && stage.includes('demo.py')))
  }
})

test('timeouts and an unconfirmed diagnostic cannot authorize an edit', async () => {
  for (const detail of ['Нет вывода за 2 секунды. Проверка остановлена.', failed.detail]) {
    const run = await exercise([{ status: 'failed', detail }])
    assert.deepEqual(run.trace, ['route', 'check'])
    assert.deepEqual(run.checks, [original])
    assert.deepEqual(run.commits, [])
    assert.deepEqual(run.execution, { mode: 'agent', operation: 'run', outcome: 'failed', check: 'failed' })
  }
})

for (const strategy of ['repair', 'once']) {
  test(`a confirmed failure unlocks an edit and the verified candidate publishes at finish (${strategy})`, async () => {
    const run = await exercise([failed, ok], { strategy })
    assert.deepEqual(run.trace, ['route', 'check', strategy === 'once' ? 'generate' : 'patch', 'check'])
    assert.deepEqual(run.accesses, [['edit', 'demo.py']])
    assert.deepEqual(run.checks, [original, fixed])
    const [draft] = run.drafts
    assert.equal(draft.diagnostic, failed.detail)
    assert.equal(draft.window?.text ?? draft.source, original)
    assert.ok(run.stages.some((stage) => stage.startsWith('Rust ·')))
    assert.deepEqual(run.commits, [fixed])
    assert.deepEqual(run.execution, {
      mode: 'agent',
      operation: 'edit',
      outcome: 'completed',
      check: 'passed',
    })
  })
}

test('a failed or unavailable recheck cannot publish even a well-formed correction', async () => {
  for (const result of [failed, unavailable]) {
    const run = await exercise([failed, result], { strategy: 'once' })
    assert.deepEqual(run.trace, ['route', 'check', 'generate', 'check'])
    assert.deepEqual(run.checks, [original, fixed])
    assert.equal(run.execution.outcome, 'failed')
    assert.equal(run.execution.check, result.status)
    assert.deepEqual(run.commits, [])
  }
})

test('a declined route, mismatched target or legacy host grants no launch or file access', async () => {
  for (const options of [
    { route: { tool: 'chat' } },
    { activeFile: { name: 'other.py', version: 'a'.repeat(64) } },
    { question: 'Запусти demo.py, если будет ошибка — исправь other.py' },
    { rust: false },
  ]) {
    const run = await exercise([], options)
    assert.deepEqual(run.trace, options.route ? ['route'] : [])
    assert.equal(run.execution.outcome, 'needs_input')
    assert.deepEqual([run.accesses, run.commits], [[], []])
  }
})

test('a past failed creation cannot turn an absent program into a new file', async () => {
  const retry = { name: 'demo.py', operation: 'create', explicit: true, run: true }
  const run = await exercise([], { missing: true, retry })
  assert.deepEqual(run.trace, ['route'])
  assert.deepEqual(run.accesses, [['edit', 'demo.py']])
  assert.equal(run.execution.outcome, 'needs_input')
  assert.deepEqual(run.commits, [])
})

test('a model cannot redirect a correction to another file after the initial failure', async () => {
  const run = await exercise([failed, ok], { draft: { ...patch, path: 'other.py' } })
  assert.deepEqual(run.trace, ['route', 'check', 'patch'])
  assert.deepEqual(run.accesses, [['edit', 'demo.py']])
  assert.deepEqual(run.checks, [original])
  assert.equal(run.execution.outcome, 'failed')
  assert.deepEqual(run.commits, [])
})

test('a read-only check on a branch file can publish its receipt inside the history transaction', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-conditional-'))
  const chats = history(dir)
  t.after(() => {
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const files = workspace(dir, chats, dir)
  const model = 'fake'
  const { id, turn } = chats.begin({ model, question: 'Создай demo.py' }).finish('Создан')
  const target = { id, branch: 'root' }
  const file = files.action(target, { name: 'demo.py', explicit: true, operation: 'create' })
  file.commit(target, fixed)
  files.bind({ ...target, name: file.name }, turn)
  for (const prompt of [question, 'Запусти demo.py']) {
    const data = { ...target, model, question: prompt }
    const job = chats.begin(data)
    const task = await harness({
      rust: true,
      data,
      files,
      intent: candidate(data),
      messages: job.messages,
      emit() {},
      async generate(_model, _messages, _signal, chunk, _limit, _meter, { properties }) {
        chunk(JSON.stringify({ tool: properties.tool.enum[1] }))
      },
      check: async () => ok,
    })
    assert.equal(task.publication, undefined)
    let receipt
    const saved = job.finish(
      (destination) => {
        receipt = task.finish(destination)
        return receipt.text
      },
      undefined,
      () => receipt.execution,
    )
    assert.deepEqual(saved.execution, {
      mode: 'agent',
      operation: 'run',
      outcome: 'completed',
      check: 'passed',
    })
  }
  assert.equal(chats.edit('/read', target).turns.length, 3)
})

test('the host rejects a premature success receipt instead of skipping the mandatory recheck', async (t) => {
  const core = createCoreHost()
  t.after(() => core.stop())
  let replaced = false
  const host = {
    withCore: (signal, use) =>
      core.withCore(signal, (send, lifetime) =>
        use(async (event) => {
          const reply = await send(event)
          if (reply.type !== 'propose' || reply.step !== 'verify') return reply
          replaced = true
          return {
            type: 'receipt',
            seq: reply.seq,
            operation: 'edit',
            outcome: 'completed',
            check: 'passed',
            publish: true,
          }
        }, lifetime),
      ),
  }
  const run = await bindCore(host, exercise)([failed, ok])
  assert.ok(replaced)
  assert.deepEqual(run.trace, ['route', 'check', 'patch'])
  assert.equal(run.execution.outcome, 'failed')
  assert.deepEqual(run.commits, [])
})
