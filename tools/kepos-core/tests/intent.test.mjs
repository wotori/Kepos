import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../../qwen-runner/history.mjs'
import { workspace } from '../../qwen-runner/kepos/workspace.mjs'
import { modelRuntime } from '../../qwen-runner/kepos/runtime.mjs'
import { harness } from '../../qwen-runner/kepos/harness.mjs'
import { createHistoryReader } from '../../qwen-runner/kepos/core-store.mjs'
import { bindCore, createCoreHost } from '../../qwen-runner/kepos/core-transport.mjs'

const agent = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 }
const model = 'llama'

function controller(t, observe) {
  const core = createCoreHost()
  t.after(() => core.stop())
  return {
    withCore: (signal, use) =>
      core.withCore(signal, (send, lifetime) =>
        use(async (event) => {
          const reply = await send(event)
          return observe(event, reply) ?? reply
        }, lifetime),
      ),
  }
}

test('live retry belongs to the exact failed turn and branch, including with Rust SQLite prompts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-intent-'))
  const chats = history(dir, { rust: true })
  const reader = createHistoryReader(dir, chats)
  const files = workspace(dir, chats, dir)
  const events = []
  const host = controller(t, (event) => {
    if (['resolve_intent', 'confirm_intent'].includes(event.type)) events.push(event)
  })
  let calls = 0
  const runtime = modelRuntime({
    chats,
    reader,
    files,
    rust: true,
    models: { stop() {} },
    async generate(_model, _messages, _signal, emit, _limit, _meter, { properties }) {
      calls++
      if (properties.tool) emit(JSON.stringify({ tool: properties.tool.enum[1] }))
      else emit(JSON.stringify({ source: calls === 2 ? '' : 'print(123)\n' }))
      return { finishReason: 'stop' }
    },
  })
  t.after(() => {
    runtime.stop()
    reader.stop()
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = bindCore(host, async (question, id = '', branch = 'root') => {
    const stream = []
    const result = await runtime.foreground(
      '/turn',
      {
        protocol: 1,
        requestId: randomUUID(),
        id,
        branch,
        model,
        thinking: false,
        selection: agent,
        question,
      },
      t.signal,
      () => (value) => stream.push(value),
    )
    assert.ok(result.streamed)
    return { text: stream.find((e) => e.text).text, ...stream.at(-1) }
  })
  const first = await send('Создай скрипт ~/private-intent.py')
  assert.match(first.text, /Попробуй ещё раз/)
  assert.equal(calls, 2)
  const { id, turn } = first
  const { branch } = chats.edit('/branch', {
    id,
    branch: 'root',
    at: turn,
    side: 'question',
    start: 0,
    quote: 'Создай',
    title: 'Копия',
  })
  const copy = chats.importTree(chats.exportTree(id))
  for (const [target, fork] of [
    [id, branch],
    [copy.id, 'root'],
  ]) {
    const denied = await send('Повтори без запуска', target, fork)
    assert.equal(denied.execution.outcome, 'needs_input')
    assert.equal(calls, 2)
    assert.equal(existsSync(join(dir, 'private-intent.py')), false)
  }
  const done = await send('Попробуй ещё раз, но не запускай', id)
  assert.equal(done.execution.check, 'skipped')
  assert.match(done.text, /Без запуска/)
  assert.equal(readFileSync(join(dir, 'private-intent.py'), 'utf8'), 'print(123)\n')
  assert.equal((await send('Повтори', id)).execution.outcome, 'needs_input')
  assert.equal(calls, 4)
  assert.deepEqual(
    events.filter((e) => e.type === 'confirm_intent'),
    Array(2).fill({ type: 'confirm_intent', decision: 'create' }),
  )
  assert.doesNotMatch(JSON.stringify(events), /private|Создай|print|Повтори|\.py/)
})

test('no invocation or lookup for ambiguous requests or a forged upgrade to a launch', async (t) => {
  const host = controller(t, (_event, reply) =>
    reply.type === 'intent_ready' ? { ...reply, check: true } : reply,
  )
  for (const [question, expected] of [
    ['Запусти', /имя программы/],
    ['Исправь код', /Нет активного файла/],
    ['Повтори', /исходный запрос/],
    ['«Создай secret.py»', /Уточните действие/],
    ['Исправь demo.py без запуска и покажи команду запуска', /Проверьте сборку Rust/],
  ]) {
    const accesses = []
    const task = await bindCore(
      host,
      harness,
    )({
      data: { model, question },
      rust: true,
      agent,
      messages: [],
      emit() {},
      files: {
        action() {
          accesses.push('action')
        },
      },
      generate() {
        accesses.push('generate')
      },
      check() {
        accesses.push('launch')
      },
    })
    const result = task.finish({})
    assert.match(result.text, expected)
    assert.deepEqual(accesses, [])
    assert.equal(task.publication, undefined)
  }
})
