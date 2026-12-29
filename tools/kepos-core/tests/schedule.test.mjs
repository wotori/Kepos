import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { history } from '../../qwen-runner/history.mjs'
import { backgroundJobs } from '../../qwen-runner/kepos/background-jobs.mjs'

const agent = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 }
const file = { name: 'demo.py', version: 'a'.repeat(64) }
const create = 'Создай demo.py без запуска'
const edit = 'Исправь demo.py без запуска'

async function until(condition) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return
    await delay(5)
  }
  assert.fail('Timed out waiting for native scheduling')
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-schedule-'))
  const chats = history(dir)
  const calls = []
  const runtime = {
    occupied() {
      // Interrupt the first native scheduling round before its reply, without
      // relying on how long spawning the release binary happens to take.
      if (runtime.duringSelection) {
        queueMicrotask(runtime.duringSelection)
        delete runtime.duringSelection
      }
      if (runtime.busy) runtime.observedBusy = true
      return !!runtime.busy
    },
    async foreground(route, request, signal, start, guard) {
      calls.push(request)
      if (!guard() || signal.aborted || runtime.busy) return { status: 409 }
      const { mode } = request.selection
      const operation = request.question === create ? 'create' : 'edit'
      const execution =
        mode === 'chat'
          ? { mode, outcome: 'completed' }
          : { mode, outcome: 'completed', operation, check: 'skipped' }
      const saved = chats.begin(request).finish('answer', undefined, execution, request.requestId)
      const activeFile = mode === 'agent' ? runtime.file : undefined
      start()({ type: 'result', ...saved, branch: request.branch, activeFile })
      return { streamed: true }
    },
  }
  const queue = backgroundJobs({ runtime, chats, store: chats.tasks, rust: true })
  t.after(() => {
    queue.stop()
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await queue.ready
  function add(question, group, selection = { mode: 'chat' }) {
    const request = {
      protocol: 1,
      requestId: randomUUID(),
      id: '',
      branch: 'root',
      question,
      model: 'fake',
      selection,
      thinking: false,
    }
    const result = queue.request({ action: 'submit', request, group })
    assert.equal(result.status, 200)
    assert.equal(result.body.job.state, 'queued')
    return result.body.job
  }
  function states() {
    const result = queue.request({ action: 'list' })
    assert.equal(result.status, 200)
    return result.body.jobs.map((job) => job.state)
  }
  const idle = () => until(() => !queue.busy())
  const order = () => calls.map((request) => request.question)
  return { runtime, queue, chats, calls, add, states, idle, order }
}

test('native FIFO interleaves groups and passes only the selected live file to an edit', async (t) => {
  const f = await fixture(t)
  f.runtime.file = file
  const a = randomUUID(),
    b = randomUUID()
  f.add('First', a)
  const source = f.add(create, b, agent)
  f.add('Next', a)
  assert.equal(f.add(edit, b, agent).dependsOn, source.requestId)
  await f.idle()
  assert.deepEqual(f.order(), ['First', create, 'Next', edit])
  assert.deepEqual(f.states(), Array(4).fill('completed'))
  assert.deepEqual(
    f.calls.map((r) => r.selection.target),
    [undefined, undefined, undefined, file],
  )
  assert.equal(f.calls[3].id, f.chats.tasks.recorded(source.requestId).id)
})

test('a completed predecessor without a live file pauses only the dependent branch', async (t) => {
  const f = await fixture(t)
  const group = randomUUID()
  const source = f.add(create, group, agent)
  assert.equal(f.add(edit, group, agent).dependsOn, source.requestId)
  f.add('Dependent tail', group)
  f.add('Independent')
  await f.idle()
  assert.deepEqual(f.order(), [create, 'Independent'])
  assert.deepEqual(f.states(), ['completed', 'paused', 'paused', 'completed'])
})

for (const action of ['cancel', 'delete']) {
  test(`${action} during native selection invalidates the head and wakes the next group`, async (t) => {
    const f = await fixture(t)
    const { requestId } = f.add('Head')
    f.add('Independent')
    f.runtime.duringSelection = () => {
      if (action === 'cancel') f.queue.request({ action, requestId })
      else f.chats.tasks.remove(requestId)
    }
    await f.idle()
    assert.deepEqual(f.order(), ['Independent'])
    assert.deepEqual(f.states(), action === 'cancel' ? ['cancelled', 'completed'] : ['completed'])
    assert.equal(f.chats.tasks.recorded(requestId), undefined)
  })
}

test('an earlier job resumed during native selection keeps its FIFO position', async (t) => {
  const f = await fixture(t)
  const group = randomUUID()
  const first = f.add('Cancelled', group)
  const earlier = f.add('Earlier', group)
  f.add('Later')
  f.queue.request({ action: 'cancel', requestId: first.requestId })
  assert.deepEqual(f.states(), ['cancelled', 'paused', 'queued'])
  f.runtime.duringSelection = () =>
    f.queue.request({ action: 'resume', requestId: earlier.requestId, confirm: true })
  await f.idle()
  assert.deepEqual(f.order(), ['Earlier', 'Later'])
  assert.deepEqual(f.states(), ['cancelled', 'completed', 'completed'])
})

test('shutdown during selection leaves the journal untouched and never starts a model', async (t) => {
  const f = await fixture(t)
  f.add('Head')
  const before = f.chats.tasks.list()
  f.runtime.duringSelection = () => f.queue.stop()
  await f.idle()
  assert.equal(f.queue.request({ action: 'list' }).status, 503)
  assert.deepEqual(f.chats.tasks.list(), before)
  assert.deepEqual(f.order(), [])
})

test('a foreground user taking the model slot during selection defers dispatch', async (t) => {
  const f = await fixture(t)
  f.add('Head')
  f.runtime.duringSelection = () => {
    f.runtime.busy = true
  }
  await until(() => f.runtime.observedBusy || f.calls.length)
  assert.deepEqual(f.order(), [])
  assert.deepEqual(f.states(), ['queued'])
  f.runtime.busy = false
  await f.idle()
  assert.deepEqual(f.order(), ['Head'])
  assert.deepEqual(f.states(), ['completed'])
})
