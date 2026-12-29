// Real Rust edit session and task budget. Only the model, file and launch
// are synthetic, so a search cannot accidentally touch a local workspace.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withEditorPack } from '../../qwen-runner/kepos/editor-pack.mjs'
import { conversationServer } from '../../qwen-runner/talk.mjs'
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

async function exercise(steps, maxCalls = 6, source = original, question = 'Обнови подпись в demo.py') {
  const data = { question, model: 'fake' }
  const events = [],
    prompts = [],
    checks = [],
    commits = []
  const emit = (event) => events.push(event)
  async function generate(_model, messages, _signal, chunk, _limit, _meter, { properties }) {
    if (properties.tool) return chunk(JSON.stringify({ tool: 'edit' }))
    const step = steps[prompts.length]
    prompts.push({
      input: JSON.parse(messages.at(-1).content),
      actions: properties.action.enum,
      instructions: messages[0].content,
    })
    chunk(JSON.stringify(step ?? { action: 'stop', old: '', new: '', start: 0, end: 0 }))
  }
  const budget = taskBudget({ model: data.model, generate, emit, maxCalls })
  const file = {
    name: 'demo.py',
    source,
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
  return {
    inputs: prompts.map((p) => p.input),
    prompts,
    checks,
    commits,
    receipt,
    publication: task.publication,
  }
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

function readerHost(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-pack-'))
  const core = createCoreHost()
  t.after(() => {
    core.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const path = join(dir, 'reader.json')
  const skill = {
    id: 'read_label',
    version: 1,
    access: 'read',
    patterns: ['caption = "{query} '],
    before: 0,
    after: 0,
    calls: 1,
  }
  const install = (extra = {}) =>
    writeFileSync(path, JSON.stringify({ format: 'kepos.readers/v1', skills: [{ ...skill, ...extra }] }), {
      mode: 0o600,
    })
  return { dir, core, path, install }
}

test('the installed code pack finds a nested definition instead of its callers before validation and one commit', async (t) => {
  const { core } = readerHost(t)
  const host = await withEditorPack(core, 'tools/kepos-core/packs/code.json')
  const src =
    'game.move(0)\n' +
    'pass\n'.repeat(122) +
    'class Board:\r\n    def move(self, n):\r\n        return "private-value"\r\n' +
    'pass\n'.repeat(90)
  const action = { ...find('move'), action: 'read_python_definition' }
  const run = await bindCore(host, exercise)([action, patch], 6, src)
  assert.equal(run.inputs.length, 2)
  assert.equal(run.inputs[1].revision, 0)
  assert.equal(run.inputs[1].window.start, 124)
  assert.equal(run.inputs[1].window.end, 143)
  assert.equal(run.inputs[1].window.outline, '')
  assert.ok(run.prompts[0].actions.includes(action.action))
  assert.doesNotMatch(run.prompts[0].instructions, /\{query\}|kepos\.readers|\.json/)
  assert.equal(run.receipt.execution.check, 'passed')
  assert.deepEqual(run.checks, [src.replace(patch.old, patch.new)])
  assert.deepEqual(run.commits, run.checks)
  // An unambiguous method mentioned by the owner should cost no extra model turn.
  const direct = await bindCore(host, exercise)([patch], 2, src, 'Исправь demo.py, обнови метод move.')
  assert.equal(direct.inputs.length, 1)
  assert.deepEqual(direct.inputs[0].window, run.inputs[1].window)
  assert.deepEqual(direct.commits, run.commits)
  const ambiguous = await bindCore(host, exercise)(
    [action, patch],
    3,
    src,
    'Исправь demo.py, обнови метод move и метод test',
  )
  assert.equal(ambiguous.inputs[0].window.start, 1)
  assert.deepEqual(ambiguous.commits, run.commits)
})

test('owner snapshot is frozen, isolated by channel and cannot grant a separate model budget', async (t) => {
  const { core, path, install } = readerHost(t)
  install()
  const enabled = await withEditorPack(core, path)
  install({ access: 'draft' })
  const read = { ...find(marker), action: 'read_label' }
  const [yes, no] = await Promise.all([
    bindCore(enabled, exercise)([read, patch]),
    bindCore(core, exercise)([read, patch]),
  ])
  assert.equal(yes.commits.length, 1)
  assert.equal(yes.inputs[1].window.text, line + '\n')
  assert.equal(no.commits.length, 0)
  assert.ok(!no.prompts[0].actions.includes(read.action))
  const short = await bindCore(enabled, exercise)([read, patch], 2)
  assert.equal(short.inputs.length, 1)
  assert.equal(short.checks.length, 0)
  const over = await bindCore(enabled, exercise)([{ ...read, old: 'missing' }, read, patch])
  assert.equal(over.inputs.length, 2)
  assert.equal(over.inputs[1].issue, 'not_found')
  assert.match(over.receipt.text, /лимит вызовов навыка чтения/i)
  assert.equal(over.commits.length, 0)
  const restricted = await bindCore(enabled, exercise)([{ ...read, new: 'write' }])
  assert.equal(restricted.checks.length, 0)
  assert.equal(restricted.receipt.execution.outcome, 'failed')
})

test('owner rejects invalid, writable, linked or oversized manifests without echoing their contents', async (t) => {
  const { dir, core, path, install } = readerHost(t)
  const denied = async (input) =>
    assert.rejects(withEditorPack(core, input), (error) => {
      assert.doesNotMatch(error.message, /reader\.json|private|kepos-pack-/)
      assert.match(error.message, /KEPOS_EDITOR_PACK/)
      return true
    })
  await denied(dir)
  for (const item of [{ command: 'private' }, { access: 'draft' }, { id: 'read_range' }, { calls: 0 }]) {
    install(item)
    await denied(path)
  }
  writeFileSync(path, Buffer.from([255]))
  await denied(path)
  writeFileSync(path, ' '.repeat(8193))
  await denied(path)
  install()
  const link = path + '.link'
  symlinkSync(path, link)
  await denied(link)
  chmodSync(path, 0o622)
  await denied(path)
  chmodSync(path, 0o600)
  assert.deepEqual((await withEditorPack(core, path)).readerIds, ['read_label'])
})

test('authenticated local catalog shares installed names and the review mode', async (t) => {
  const { core, path, install, dir } = readerHost(t)
  install()
  const host = await withEditorPack({ ...core, editReview: 'serial' }, path)
  const app = conversationServer(
    join(dir, 'history'),
    async () => assert.fail('generation'),
    '',
    { snapshot: async () => ({ rows: [] }) },
    undefined,
    async () => [],
    null,
    dir,
    true,
    true,
    host,
  )
  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const url = new URL(app.url())
    const response = await fetch(url.origin + '/catalog', {
      method: 'POST',
      headers: { Origin: url.origin, 'Content-Type': 'application/json', 'X-Session': url.hash.slice(1) },
      body: '{}',
    })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.deepEqual(result.core.readers, ['read_label'])
    assert.equal(result.core.editReview, 'serial')
    assert.doesNotMatch(JSON.stringify(result), /caption|patterns|reader\.json|kepos\.readers/)
  } finally {
    app.stop()
    app.server.closeAllConnections()
    await new Promise((resolve) => app.server.close(resolve))
  }
})
