// Real owner HTTP, workspace, history and release Rust process. Only inference
// is scripted. The conditional case also uses the local macOS sandbox.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { hasSandbox, supportsGameProbe } from '../../qwen-runner/kepos/smoke.mjs'

const original = 'title = "private-title"\n' + 'x = 0\n'.repeat(90) + 'print("private-old")\n'
const agent = { mode: 'agent', strategy: 'repair', maxRepairs: 1, checkSeconds: 1 }
const rustStage = (event) => event.stage?.startsWith('Rust · ')

async function owner(t, { rust = true, externalWrite = false, initial = original } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-core-'))
  const path = join(dir, 'demo.py')
  const calls = [],
    observations = []
  async function generate(model, messages, signal, emit, limit, meter, { properties }) {
    if (properties.tool) {
      calls.push('route')
      return emit(JSON.stringify({ tool: properties.tool.enum[1] }))
    }
    const input = JSON.parse(messages.at(-1).content)
    if (properties.source) {
      calls.push('whole')
      return emit(JSON.stringify({ source: input.source ? 'print("private-full")' : initial }))
    }
    calls.push('step')
    observations.push(input)
    if (initial !== original) {
      return emit(JSON.stringify({ action: 'replace_exact', start: 0, end: 0, old: '1 / 0', new: '1 / 2' }))
    }
    if (observations.length === 1)
      return emit(JSON.stringify({ action: 'read_range', start: 92, end: 92, old: '', new: '' }))
    if (externalWrite) writeFileSync(path, 'print("external")')
    emit(
      JSON.stringify({ action: 'replace_exact', start: 0, end: 0, old: 'private-old', new: 'private-new' }),
    )
  }
  const memory = { snapshot: async () => ({ rows: [] }) }
  const app = conversationServer(dir, generate, '', memory, undefined, async () => [], null, dir, true, rust)
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    app.stop()
    const closed = new Promise((resolve) => app.server.close(resolve))
    app.server.closeAllConnections()
    await closed
    rmSync(dir, { recursive: true, force: true })
  })
  const { origin, hash } = new URL(app.url())
  const post = (route, data) =>
    fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': hash.slice(1) },
      body: JSON.stringify(data),
    })
  const catalog = await post('/catalog', {})
  assert.equal(catalog.status, 200)
  assert.deepEqual(
    (await catalog.json()).core,
    rust
      ? {
          version: 1,
          engine: 'rust',
          context: true,
          tools: true,
          recovery: true,
          gameProbe: supportsGameProbe(),
          conditionalRepair: hasSandbox(),
          outputCheck: hasSandbox(),
          editProfiles: true,
          draftProfiles: true,
          editMemory: true,
          editVariants: ['classic-v1', 'precise-v1', 'memory-v1', 'plan-v1'],
        }
      : undefined,
  )
  async function turn(request) {
    const response = await post('/turn', request)
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.doesNotMatch(text, /private-/)
    const events = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const result = events.at(-1)
    assert.equal(result.type, 'result')
    return { events, result }
  }
  const base = { protocol: 1, branch: 'root', model: 'llama', thinking: false }
  const created = await turn({
    ...base,
    id: '',
    requestId: randomUUID(),
    selection: agent,
    question: 'Создай программу в ~/demo.py без запуска',
  })
  assert.equal(created.events.some(rustStage), rust)
  assert.equal(readFileSync(path, 'utf8'), initial)
  const {
    id,
    activeFile: { name, version },
  } = created.result
  const edit = {
    ...base,
    id,
    requestId: randomUUID(),
    selection: { ...agent, target: { name, version } },
    question: 'Исправь программу без запуска',
  }
  return { edit, path, calls, observations, post, turn }
}

test(
  'a stdout mismatch on a run stays private, read-only and failed in history',
  {
    skip: !supportsGameProbe(),
    timeout: 30000,
  },
  async (t) => {
    const { edit, path, calls, post, turn } = await owner(t)
    const before = statSync(path, { bigint: true })
    const task = {
      ...edit,
      question: 'Запусти ~/demo.py\nОжидаемый вывод: 42',
      selection: { ...edit.selection, checkSeconds: 3 },
    }
    const { events, result } = await turn(task)
    assert.ok(events.some((e) => e.stage?.startsWith('Сверяю вывод')))
    assert.deepEqual(result.execution, {
      mode: 'agent',
      operation: 'run',
      outcome: 'failed',
      check: 'failed',
    })
    assert.deepEqual(calls, ['route', 'whole', 'route'])
    const after = statSync(path, { bigint: true })
    assert.equal(after.ino, before.ino)
    assert.equal(after.mtimeNs, before.mtimeNs)
    const view = await (await post('/read', { id: edit.id, branch: edit.branch })).json()
    assert.match(view.turns.at(-1).answer, /не совпал/)
    assert.doesNotMatch(JSON.stringify(view), /private-old/)
  },
)

test(
  'real sandbox checks the original Python failure, verifies its repair and keeps a working file untouched',
  { skip: !supportsGameProbe(), timeout: 30000 },
  async (t) => {
    const initial = 'title = "private-title"\n' + 'x = 0\n'.repeat(90) + 'print(1 / 0)\n'
    const { edit, path, turn, post, calls, observations } = await owner(t, { initial })
    const question = 'Запусти ~/demo.py, если будет ошибка — исправь её'
    const task = { ...edit, question, selection: { ...edit.selection, checkSeconds: 3 } }
    const { result } = await turn(task)
    assert.deepEqual(result.execution, {
      mode: 'agent',
      operation: 'edit',
      outcome: 'completed',
      check: 'passed',
    })
    assert.equal(observations.length, 1)
    assert.match(observations[0].diagnostic, /Строка 92\. ZeroDivisionError/)
    assert.match(observations[0].window.text, /print\(1 \/ 0\)/)
    assert.equal(readFileSync(path, 'utf8'), initial.replace('1 / 0', '1 / 2'))
    const stat = statSync(path, { bigint: true })
    const replay = await turn(task)
    assert.equal(replay.result.turn, result.turn)
    const { name, version } = result.activeFile
    const second = await turn({
      ...task,
      requestId: randomUUID(),
      selection: { ...task.selection, target: { name, version } },
    })
    assert.deepEqual(second.result.execution, {
      mode: 'agent',
      operation: 'run',
      outcome: 'completed',
      check: 'passed',
    })
    assert.deepEqual(calls, ['route', 'whole', 'route', 'step', 'route'])
    const now = statSync(path, { bigint: true })
    assert.equal(now.ino, stat.ino)
    assert.equal(now.mtimeNs, stat.mtimeNs)
    const view = await (await post('/read', { id: edit.id, branch: edit.branch })).json()
    assert.equal(view.turns.length, 3)
    assert.doesNotMatch(JSON.stringify(view), /private-title|ZeroDivisionError|1 \/ 0/)
  },
)

test('owner repair reads a second window, publishes one private edit and replays its receipt', async (t) => {
  const { edit, path, calls, observations, post, turn } = await owner(t)
  const { events, result } = await turn(edit)
  assert.equal(events.filter(rustStage).length, 2)
  assert.deepEqual(result.execution, {
    mode: 'agent',
    operation: 'edit',
    outcome: 'completed',
    check: 'skipped',
  })
  assert.match(observations[0].window.text, /private-title/)
  assert.doesNotMatch(JSON.stringify(observations[0]), /private-old/)
  assert.equal(observations[1].window.text, 'print("private-old")\n')
  assert.equal(readFileSync(path, 'utf8'), original.replace('private-old', 'private-new'))
  const replay = await turn(edit)
  assert.equal(replay.result.turn, result.turn)
  assert.deepEqual(calls, ['route', 'whole', 'route', 'step', 'step'])
  const history = await (await post('/read', { id: edit.id, branch: edit.branch })).json()
  assert.equal(history.turns.length, 2)
  assert.doesNotMatch(JSON.stringify(history), /private-/)
})

test('an external write after reading the window prevents publication', async (t) => {
  const { edit, path, turn } = await owner(t, { externalWrite: true })
  const { result } = await turn(edit)
  assert.equal(result.execution.outcome, 'failed')
  assert.equal(result.activeFile, undefined)
  assert.equal(readFileSync(path, 'utf8'), 'print("external")')
})

test('HTTP cannot opt in and the once strategy stays on the whole-file path', async (t) => {
  for (const rust of [false, true]) {
    const { edit, post, turn, path, calls } = await owner(t, { rust })
    if (rust) edit.selection.strategy = 'once'
    assert.equal((await post('/turn', { ...edit, rust: true })).status, 400)
    assert.equal((await post('/turn', { ...edit, selection: { ...edit.selection, rust: true } })).status, 400)
    const { events } = await turn(edit)
    assert.equal(events.some(rustStage), rust)
    assert.deepEqual(calls, ['route', 'whole', 'route', 'whole'])
    assert.equal(readFileSync(path, 'utf8'), 'print("private-full")')
  }
})
