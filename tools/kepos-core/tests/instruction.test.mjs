import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actionIntent } from '../../qwen-runner/kepos/action-intent.mjs'
import { instructionCases } from '../../qwen-runner/kepos/action-intent.cases.mjs'
import { inspectInstruction } from '../../qwen-runner/kepos/action-scope.mjs'
import { bindCore, createCoreHost, CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'

test('all single-file instructions agree with the standalone host, including rejected requests', async (t) => {
  const owner = createCoreHost()
  t.after(() => owner.stop())
  const inspect = bindCore(owner, inspectInstruction)
  const cases = new Set()
  instructionCases(
    (_title, run) => run(),
    (q) => {
      if (typeof q === 'string') {
        cases.add(q)
        if (q.includes('Traceback (most recent call last):')) cases.add('\uFEFF' + q)
      }
      return actionIntent(q)
    },
  )
  assert.ok(cases.size >= 312)
  t.diagnostic(cases.size + ' distinct requests')
  for (const question of cases) {
    const { intent } = await inspect(question, t.signal)
    assert.deepEqual(intent, actionIntent(question), question)
  }
})

test('an isolated parse only receives the latest request and cannot upgrade a host permission', async (t) => {
  const question = 'Создай demo.py без запуска'
  const host = createCoreHost()
  t.after(() => host.stop())
  for (const modify of [
    (result) => {
      result.intent.name = 'other.py'
    },
    (result) => {
      result.intent.run = true
    },
    (result) => {
      result.action.check = true
    },
    (result) => {
      result.action.kind = 'edit'
    },
    (result) => {
      result.intent.traceback = { error: 'fiction', frames: [] }
    },
    (result) => {
      result.type = 'unknown'
    },
  ]) {
    const inspect = bindCore(
      {
        withCore: (signal, use) =>
          host.withCore(signal, (send, life) =>
            use(async (event) => {
              assert.deepEqual(event, { type: 'parse_instruction', question })
              const reply = await send(event)
              modify(reply)
              return reply
            }, life),
          ),
      },
      inspectInstruction,
    )
    await assert.rejects(inspect(question, t.signal), CoreTransportError)
  }
})
