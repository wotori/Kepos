// Real SQLite, native lineage and token reservation. Only inference is
// synthetic. The provider records exactly what would be sent to a model.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../../qwen-runner/history.mjs'
import { estimatePrompt, reserveContext } from '../../qwen-runner/kepos/context-meter.mjs'
import { reserveNative } from '../../qwen-runner/kepos/core-context.mjs'
import { modelRuntime } from '../../qwen-runner/kepos/runtime.mjs'
import { terminalBridge } from '../../qwen-runner/kepos/terminal.mjs'
import { workspace } from '../../qwen-runner/kepos/workspace.mjs'
import { createHistoryReader } from '../../qwen-runner/kepos/core-store.mjs'

const question = 'А что меняется ближе к полюсам?'
const answer = 'Продолжительность дня меняется сильнее.'
const older = [
  'Почему меняются времена года?',
  'Как влияет наклон земной оси?',
  'Что определяет длину дня?',
  'Когда наступает равноденствие?',
]
const recent = 'Влияет ли широта на восход солнца?'
const base = { model: 'llama', question, replyLength: 'short' }
const turn = (id, branch, question, answer = 'Обычный ответ.') => ({ id, branch, question, answer })
const fork = (id, parent, at, quote) => ({ id, title: id, parent, at, quote, start: 0, side: 'answer' })
const large = [
  turn('first', 'root', older[0], 'private-answer ' + 'x'.repeat(28000)),
  turn('second', 'root', recent),
]

function fixture(t, turns = large, branches = []) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-recall-'))
  const chats = history(dir)
  t.after(() => {
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id } = chats.importTree({ format: 'kepos.tree/v1', title: 'Времена года', turns, branches })
  const signal = new AbortController().signal
  const input = { ...base, id, branch: 'root' }
  async function ask(route, data, { capacity = 8192, rust = true } = {}) {
    const calls = []
    async function generate(_model, messages, signal, emit, requested, _meter, schema, reserve) {
      const original = structuredClone(messages)
      const window = await (reserve ?? reserveContext)(messages, capacity, requested, undefined, signal)
      calls.push({ reserve, original, messages, window })
      emit(schema ? JSON.stringify({ tool: 'chat' }) : answer)
    }
    if (route === 'terminal') {
      const bridge = terminalBridge(dir, { rust, generate })
      try {
        await bridge.request('/send', data, signal, () => {})
      } finally {
        bridge.close()
      }
    } else {
      const reader = rust ? createHistoryReader(dir, chats) : null
      const runtime = modelRuntime({
        chats,
        reader,
        rust,
        generate,
        files: workspace(dir, chats, dir),
        attachments: true,
        models: { stop() {} },
        memory: { snapshot: async () => ({ rows: [] }) },
      })
      try {
        const reply = await runtime.foreground(route, data, signal, () => () => {})
        assert.equal(reply.streamed, true)
      } finally {
        reader?.stop()
        runtime.stop()
      }
    }
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].messages, calls[0].original)
    return calls[0]
  }
  return { chats, input, ask }
}

function assertRecall(window, kept, questions) {
  assert.equal(window.recalled, questions.length)
  assert.equal(window.input, estimatePrompt(window.messages))
  assert.equal(window.limit, 256)
  assert.deepEqual(window.messages[0], kept[0])
  assert.deepEqual(window.messages.slice(2), kept.slice(2))
  const first = window.messages[1]
  assert.equal(first.role, 'user')
  assert.ok(first.content.endsWith(kept[1].content))
  const prefix = first.content.slice(0, -kept[1].content.length)
  assert.match(prefix, /цитаты|справки/iu)
  assert.ok(prefix.includes(JSON.stringify(questions)))
  assert.doesNotMatch(JSON.stringify(window.messages), /private-|Как растут|Почему летают/)
}

test('terminal recall uses the exact nested fork, excluding sibling turns, answer quotes and notes', async (t) => {
  const turns = [
    turn('sun', 'root', older[0], 'private-root'),
    turn('later', 'root', 'Как растут деревья?'),
    turn('axis', 'parent', older[1], 'private-parent'),
    turn('sibling', 'other', 'Почему летают птицы?'),
    turn('day', 'leaf', older[2], 'private-leaf'),
    turn('season', 'leaf', older[3], 'private-season'),
    ...Array.from({ length: 12 }, (_, i) =>
      turn('kept' + i, 'leaf', 'Сколько света в день ' + (i + 1) + '?'),
    ),
  ]
  const { chats, input, ask } = fixture(t, turns, [
    fork('parent', 'root', 'sun', 'private-root'),
    fork('other', 'root', 'sun', 'private-root'),
    fork('leaf', 'parent', 'axis', 'private-parent'),
  ])
  const root = chats.edit('/read', input)
  const branch = root.branches.find((b) => b.title === 'leaf').id
  const data = { ...input, branch }
  await assert.rejects(ask('terminal', { ...input, branch: 'missing' }), { message: 'branch' })
  chats.edit('/note', {
    ...input,
    at: root.turns[0].id,
    side: 'answer',
    start: 0,
    quote: 'private-root',
    text: 'private-note',
  })
  const before = chats.edit('/read', data).turns
  const kept = chats.begin(data).messages
  const { window } = await ask('terminal', data)
  assert.equal(window.omitted, 4)
  assertRecall(window, kept, older)
  const after = chats.edit('/read', data).turns
  assert.deepEqual(after.slice(0, -1), before)
  assert.equal(after.at(-1).question, question)
  assert.equal(after.at(-1).answer, answer)
})

test('the twelve-turn cut and later token eviction share a single chronological prefix', async (t) => {
  const { chats, input, ask } = fixture(t, [
    turn('start', 'root', older[0], 'private-origin'),
    turn('large', 'root', older[1], 'private-answer ' + 'x'.repeat(28000)),
    ...Array.from({ length: 11 }, (_, i) =>
      turn('kept' + i, 'root', 'Во сколько закат в день ' + (i + 1) + '?'),
    ),
  ])
  const kept = await reserveContext(chats.begin(input).messages, 8192, 256)
  const { window } = await ask('terminal', input)
  assert.equal(window.omitted, 2)
  assertRecall(window, kept.messages, older.slice(0, 2))
})

for (const tight of [false, true]) {
  test(
    'saved owner chat evicts an oversized pair' +
      (tight ? ' without reducing reply space' : ' and recalls its question'),
    async (t) => {
      const { chats, input, ask } = fixture(t)
      const original = chats.begin(input).messages
      const kept = [original[0], ...original.slice(3)]
      const capacity = tight ? estimatePrompt(kept) + 256 : 8192
      const data = {
        ...input,
        protocol: 1,
        requestId: randomUUID(),
        selection: { mode: 'chat' },
        thinking: false,
      }
      const { window } = await ask('/turn', data, { capacity })
      assert.equal(window.omitted, 1)
      if (tight) {
        assert.equal(window.recalled ?? 0, 0)
        assert.deepEqual(window.messages, kept)
        assert.equal(window.limit, 256)
      } else assertRecall(window, kept, [older[0]])
    },
  )
}

test('new chats, temporary turns, attachments, manual files and JS keep their original reservation', async (t) => {
  const { ask, input } = fixture(t)
  const attachment = { kind: 'text', data: Buffer.from('private-attachment').toString('base64') }
  for (const [route, data, rust] of [
    ['terminal', base, true],
    ['terminal', input, false],
    ['/temporary', { ...base, turns: large }, true],
    ['/send', { ...input, attachment, model: 'ollama:local' }, true],
    ['/send', { ...input, file: { name: 'note.txt', version: null } }, true],
  ]) {
    const { reserve, original, window } = await ask(route, data, { rust })
    assert.equal(reserve, rust ? reserveNative : undefined)
    assert.deepEqual(window, await reserveContext(original, 8192, 256))
  }
})

test('the agent router only sees the current action', async (t) => {
  const { ask, input } = fixture(t)
  const selection = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 }
  const data = {
    ...input,
    protocol: 1,
    requestId: randomUUID(),
    selection,
    thinking: false,
    question: 'Покажи файлы этой ветки',
  }
  const { window } = await ask('/turn', data)
  assert.equal(window.recalled ?? 0, 0)
  assert.equal(window.messages.length, 2)
  assert.equal(window.messages[1].content, data.question)
})
