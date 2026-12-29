// Real task controller, multiplexed Rust editor, tokenizer adapter and SSE.
// Only the local HTTP endpoints and the approved working file are fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamChat } from '../../qwen-runner/local.mjs'
import { nativeProvider } from '../../qwen-runner/kepos/core-provider.mjs'
import { reserveNative } from '../../qwen-runner/kepos/core-context.mjs'
import { bindCore, createCoreHost, CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'
import { candidate, harness } from '../../qwen-runner/kepos/harness.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'
import { compactEdit, compactDraft } from '../../qwen-runner/kepos/strategies/compact.mjs'
import {
  editMemory,
  remainingEdits,
  validateTargets,
} from '../../qwen-runner/kepos/strategies/edit-memory.mjs'

const change = (old, value) => ({ action: 'replace_exact', old, new: value, start: 0, end: 0 })
const question = 'Исправь demo.py и проверь запуск'
const source = 'first = 1\n' + '# private padding\n'.repeat(140) + 'last = 0\n'

async function run(
  t,
  {
    task = question,
    original = source,
    replies,
    fail = false,
    overfull = false,
    memory = false,
    large = false,
  },
) {
  const host = createCoreHost()
  t.after(() => host.stop())
  const data = { question: task, model: 'llama' }
  const calls = [],
    counts = [],
    checks = [],
    commits = [],
    events = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const path = new URL(url).pathname
    if (path === '/v1/models') return Response.json({ data: [{ id: 'local.gguf' }] })
    if (path === '/props')
      return Response.json({ default_generation_settings: { n_ctx: large ? 4096 : 1024 } })
    if (path === '/tokenize') {
      const { content } = JSON.parse(opts.body)
      const last = content.split('\n').at(-1)
      const input = last.startsWith('{') ? JSON.parse(last) : {}
      const size = input.window?.text.length ?? input.checkpoint?.tail.length ?? 0
      const history = content.includes('private-old')
      counts.push({ history, size })
      return Response.json({ tokens: Array(history || (overfull && size) ? 2000 : size + 200).fill(1) })
    }
    if (path !== '/v1/chat/completions') throw Error(path)
    const { messages, max_tokens } = JSON.parse(opts.body)
    calls.push({ messages, max_tokens })
    const reply = replies.shift()
    const cut = typeof reply === 'string'
    const records = [
      { choices: [{ delta: { content: cut ? reply : JSON.stringify(reply) } }] },
      { choices: [{ delta: {}, finish_reason: cut ? 'length' : 'stop' }] },
      { choices: [], usage: { prompt_tokens: 400, completion_tokens: 10 } },
    ]
    return new Response(
      records.map((x) => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n',
    )
  })
  const generate = (id, rows, signal, emit, limit, meter, schema) =>
    streamChat(id, rows, signal, emit, limit, meter, schema, meter.reserve, nativeProvider)
  const emit = (event) => events.push(event)
  const signal = new AbortController().signal
  const budget = taskBudget({ model: data.model, generate, signal, emit })
  const file = {
    name: 'demo.py',
    source: original,
    validate() {},
    commit(target, text) {
      commits.push(text)
      return { name: 'demo.py', version: '2' }
    },
  }
  const result = await bindCore(
    host,
    harness,
  )({
    rust: true,
    ...(memory && {
      agent: { mode: 'agent', editProfile: 'memory-v1', maxRepairs: 1, checkSeconds: 1, strategy: 'repair' },
    }),
    data,
    intent: candidate(data),
    budget,
    emit,
    messages: [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'private-old' },
      { role: 'assistant', content: 'old' },
      { role: 'user', content: task },
    ],
    files: { action: () => file },
    check: async ({ source }) => {
      checks.push(source)
      if (fail && checks.length === 1) return { status: 'failed', detail: 'Строка 1. TypeError' }
      return { status: 'ok', detail: 'Проверено.' }
    },
  })
  assert.equal(commits.length, 0)
  const receipt = result.finish({ id: 'target', branch: 'root' })
  assert.doesNotMatch(JSON.stringify({ receipt, events }), /private padding|private-old|unfinished/)
  return { calls, counts, checks, commits, events, receipt, budget: budget.snapshot() }
}

test('small windows keep the task, search hit and diagnostic while editing a full file', async (t) => {
  const r = await run(t, {
    fail: true,
    replies: [
      { tool: 'edit' },
      { action: 'find_text', old: 'last =', new: '', start: 0, end: 0 },
      change('last = 0', 'last = 2'),
      change('first = 1', 'first = 3'),
    ],
  })
  const edited = source.replace('last = 0', 'last = 2')
  assert.deepEqual(r.commits, [edited.replace('first = 1', 'first = 3')], JSON.stringify(r.receipt))
  assert.deepEqual(r.checks, [edited, ...r.commits])
  assert.equal(r.calls.length, 4)
  assert.equal(r.budget.calls, 4)
  assert.equal(r.budget.repairs, 1)
  const inputs = r.calls.slice(1).map(({ messages, max_tokens }) => {
    assert.equal(messages.length, 2)
    assert.ok(max_tokens >= 341)
    const input = JSON.parse(messages[1].content)
    assert.ok(input.request.includes('demo.py'))
    return input
  })
  assert.ok(
    r.counts.some(
      (entry, i) =>
        entry.history && entry.size > 0 && r.counts[i + 1]?.size === entry.size && !r.counts[i + 1].history,
    ),
  )
  assert.ok(inputs[0].window.end < 80)
  assert.match(inputs[1].window.text, /last = 0/)
  assert.equal(inputs[2].diagnostic, 'Строка 1. TypeError')
  assert.deepEqual(inputs[2].changedAtByRevision, [142])
  assert.match(inputs[2].window.text, /first = 1/)
  assert.match(JSON.stringify(r.events), /Контекст сжат/)
})

const multi = 'Исправь demo.py. Замени first = 1 на first = 3 и last = 0 на last = 2. Проверь запуск.'
const pairs = {
  targets: [
    { old: 'first = 1', new: 'first = 3' },
    { old: 'last = 0', new: 'last = 2' },
  ],
}

for (const large of [true, false])
  test('memory profile holds publication across distant early finishes, large=' + large, async (t) => {
    const r = await run(t, {
      memory: true,
      large,
      task: multi,
      replies: [{ tool: 'edit' }, pairs, change('first = 1', 'first = 3'), change('last = 0', 'last = 2')],
    })
    const final = source.replace('first = 1', 'first = 3').replace('last = 0', 'last = 2')
    assert.deepEqual(r.commits, [final], JSON.stringify(r.receipt))
    assert.deepEqual(r.checks, [final])
    assert.equal(r.budget.calls, 4)
    assert.equal(r.calls[1].messages.length, 2)
    assert.doesNotMatch(JSON.stringify(r.calls[1]), /private padding|private-old/)
    const input = JSON.parse(r.calls[3].messages.at(-1).content)
    assert.equal(Object.keys(input).at(-1), 'request')
    assert.deepEqual(input.pending, [{ old: 'last = 0', new: 'last = 2' }])
    assert.match(input.window.text, /last = 0/)
    assert.doesNotMatch(input.window.text, /first = 3/)
    assert.deepEqual(input.memory.changedAtByRevision, [1])
    assert.equal(input.memory.stepsLeft, 10)
    assert.equal(input.memory.repairsLeft, 1)
    assert.equal(input.memory.failedRevision, null)
    if (large)
      assert.deepEqual(input.memory.recent, [
        { revision: 1, old: 'first = 1', new: 'first = 3', clipped: false },
      ])
    else assert.equal(input.memory.recent, undefined)
    assert.doesNotMatch(JSON.stringify([r.events, r.receipt]), /first = 3|last = 2/)
  })

test('a failed check survives context reduction without counting a planner step', async (t) => {
  const r = await run(t, {
    memory: true,
    fail: true,
    replies: [{ tool: 'edit' }, change('first = 1', 'first = 2'), change('first = 2', 'first = 3')],
  })
  assert.equal(r.calls.length, 3)
  assert.equal(r.commits.length, 1, JSON.stringify(r.receipt))
  const input = JSON.parse(r.calls[2].messages.at(-1).content)
  assert.equal(input.memory.failedRevision, 1)
  assert.equal(input.memory.repairsLeft, 0)
  assert.equal(input.diagnostic, 'Строка 1. TypeError')
  assert.equal(input.memory.recent, undefined)
})

test('a fabricated target or refusal halfway through leaves both file and verification untouched', async (t) => {
  for (const plan of [{ targets: [pairs.targets[0], { old: 'last = 0', new: 'other = 42' }] }, pairs]) {
    await t.test(plan === pairs ? 'stop' : 'invented', async (t) => {
      const r = await run(t, {
        memory: true,
        task: multi,
        replies: [
          { tool: 'edit' },
          plan,
          change('first = 1', 'first = 3'),
          { action: 'stop', start: 0, end: 0, old: '', new: '' },
        ],
      })
      assert.equal(r.commits.length + r.checks.length, 0)
      assert.equal(r.calls.length, plan === pairs ? 4 : 2)
    })
  }
})

test('the adapter refuses unsupported memory claims, forged prior edits and unchecked goals', () => {
  const journal = editMemory(1)
  journal.applied(1, { old: 'old', new: 'accepted' })
  journal.failed(1)
  const cursor = { revision: 1, steps: 1, repairs: 1, window: { lines: 4 } }
  const memory = {
    stepsLeft: 10,
    repairsLeft: 0,
    failedRevision: 1,
    changedAtByRevision: [1],
    visited: [],
    recent: [{ revision: 1, old: 'old', new: 'accepted', clipped: false }],
  }
  const read = (changes) =>
    journal.read({ ...cursor, type: 'edit_summary', memory: { ...memory, ...changes } }, cursor)
  assert.equal(read({}).recent[0].new, 'accepted')
  for (const forged of [
    { failedRevision: null },
    { recent: [{ ...memory.recent[0], new: 'unseen' }] },
    { stepsLeft: 11 },
    { visited: [[3, 5]] },
    { repairsLeft: 1 },
  ]) {
    assert.throws(() => read(forged), CoreTransportError)
  }
  assert.throws(() => remainingEdits([{}], [0, 0]), CoreTransportError)
  assert.throws(() => validateTargets('A=3\nB=2', [{ old: 'B=2', new: 'B=4' }]), CoreTransportError)
})

test('interrupted generation sends a smaller checkpoint but publishes the entire assembled source', async (t) => {
  const prefix = 'x = 0\n'.repeat(250) + '# private padding\n'
  const r = await run(t, {
    task: 'Создай demo.py без запуска',
    original: '',
    replies: [
      { tool: 'create' },
      JSON.stringify({ source: prefix }).slice(0, -2) + 'unfinished',
      { source: 'print(x)\n' },
    ],
  })
  assert.deepEqual(r.commits, [prefix + 'print(x)\n'], JSON.stringify(r.receipt))
  assert.equal(r.calls.length, 3)
  assert.equal(r.checks.length, 0)
  const { checkpoint, request } = JSON.parse(r.calls.at(-1).messages.at(-1).content)
  assert.match(request, /demo.py/)
  assert.ok(checkpoint.tail.length <= 320 && prefix.endsWith(checkpoint.tail))
  assert.equal(checkpoint.completedLines, 251)
  assert.equal(checkpoint.remainingCharacters, 16384 - prefix.length)
  assert.match(JSON.stringify(r.events), /Сжимаю сводку файла/)
})

test('an irreducible view does not reach inference, checking or publication', async (t) => {
  const r = await run(t, { overfull: true, replies: [{ tool: 'edit' }] })
  assert.equal(r.calls.length, 1)
  assert.equal(r.counts.at(-1).size, 'first = 1\n'.length)
  assert.equal(r.checks.length + r.commits.length, 0)
})

test('adapter rejects fabricated lines and a changed checkpoint budget', async () => {
  const window = { start: 1, end: 3, lines: 3, text: 'first\nsecond\nthird\n', outline: '' }
  const edit = compactEdit(
    async () => ({
      type: 'reduced_edit',
      level: 1,
      steps: 0,
      repairs: 0,
      revision: 0,
      changes: [],
      window: { ...window, end: 1, text: 'second\n' },
    }),
    { revision: 0, window },
    0,
    0,
    () => {},
  )
  await assert.rejects(edit(1), CoreTransportError)
  const state = {
    part: 2,
    attempt: 0,
    checkpoint: { tail: window.text, completedLines: 3, outline: '', remainingCharacters: 200 },
  }
  const draft = compactDraft(
    async () => ({
      ...state,
      type: 'reduced_draft',
      level: 1,
      checkpoint: { ...state.checkpoint, remainingCharacters: 400 },
    }),
    {},
    state,
    () => {},
  )
  await assert.rejects(draft(1), CoreTransportError)
})

test('unchanged views use a single token count and can still use the ordinary reply floor', async () => {
  const rows = [
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'original' },
  ]
  const levels = []
  let counts = 0
  const fitted = await reserveNative(
    rows,
    1024,
    512,
    async () => {
      counts++
      return 810
    },
    undefined,
    undefined,
    async (level) => {
      levels.push(level)
      return 'original'
    },
  )
  assert.deepEqual(levels, [1, 2, 3])
  assert.equal(counts, 1)
  assert.equal(fitted.limit, 214)
  assert.deepEqual(fitted.messages, rows)
})

test('abort during compaction stops before recounting or advancing the editor', async () => {
  const rows = [
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'original' },
  ]
  const controller = new AbortController()
  let levels = 0
  await assert.rejects(
    reserveNative(
      rows,
      1024,
      512,
      async () => 1024,
      controller.signal,
      undefined,
      async () => {
        levels++
        controller.abort()
        return 'original'
      },
    ),
    { name: 'AbortError' },
  )
  assert.equal(levels, 1)
})
