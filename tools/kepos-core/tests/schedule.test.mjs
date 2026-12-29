import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { history } from '../../qwen-runner/history.mjs'
import { backgroundJobs } from '../../qwen-runner/kepos/background-jobs.mjs'
import { localControl } from '../../qwen-runner/kepos/queue-policy.mjs'
import { withCore } from '../../qwen-runner/kepos/core-transport.mjs'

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
  const chats = history(dir, { rust: true })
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

test('two branches producing the same filename cannot borrow or cancel each other’s output', async (t) => {
  const f = await fixture(t)
  f.runtime.busy = true
  const { id, turn } = f.chats
    .begin({ id: '', branch: 'root', model: 'fake', question: 'seed' })
    .finish('point')
  const { branch } = f.chats.edit('/branch', {
    id,
    branch: 'root',
    at: turn,
    side: 'answer',
    start: 0,
    quote: 'point',
    title: 'other',
  })
  function submit(branch, question, dependsOn, status = 200) {
    const request = {
      protocol: 1,
      requestId: randomUUID(),
      id,
      branch,
      question,
      model: 'fake',
      selection: agent,
      thinking: false,
    }
    const result = f.queue.request({ action: 'submit', request, dependsOn })
    assert.equal(result.status, status, JSON.stringify(result.body))
    return result.body.job
  }
  const act = (action, job, confirm) =>
    f.queue.request({ action, requestId: job.requestId, ...(confirm === undefined ? {} : { confirm }) })
  const root = submit('root', create)
  const fork = submit(branch, create)
  submit(branch, edit, root.requestId, 400)
  submit('root', edit, fork.requestId, 400)
  submit('root', 'Исправь other.py без запуска', root.requestId, 400)
  const a = submit('root', edit)
  const b = submit(branch, edit)
  assert.equal(a.dependsOn, root.requestId)
  assert.equal(b.dependsOn, fork.requestId)
  assert.equal(act('cancel', root).status, 200)
  assert.deepEqual(f.states(), ['cancelled', 'queued', 'paused', 'queued'])
  assert.equal(act('resume', a, false).status, 400)
  assert.equal(act('resume', a, true).status, 409)
  assert.equal(act('remove', root).status, 409)
  const blocked = submit('root', edit)
  assert.equal(blocked.state, 'paused')
  assert.equal(blocked.dependsOn, a.requestId)
  assert.equal(act('cancel', a).status, 200)
  assert.equal(act('remove', root).status, 200)
  f.runtime.file = file
  f.runtime.busy = false
  await f.idle()
  assert.deepEqual(
    f.calls.map((r) => [r.branch, r.selection.target]),
    [
      [branch, undefined],
      [branch, file],
    ],
  )
  assert.deepEqual(f.states(), ['completed', 'cancelled', 'completed', 'paused'])
  assert.equal(f.chats.edit('/read', { id, branch: 'root' }).turns.length, 1)
  assert.equal(f.chats.edit('/read', { id, branch }).turns.length, 3)
})

test('an explicit completed source loses its file authority on restart', async (t) => {
  const f = await fixture(t)
  f.runtime.file = file
  const group = randomUUID()
  const source = f.add(create, group, agent)
  await f.idle()
  f.runtime.busy = true
  const request = {
    protocol: 1,
    requestId: randomUUID(),
    id: '',
    branch: 'root',
    question: edit,
    model: 'fake',
    selection: agent,
    thinking: false,
  }
  const submit = { action: 'submit', request, group, dependsOn: source.requestId }
  assert.equal(f.queue.request(submit).body.job.dependsOn, source.requestId)
  assert.equal(f.queue.request(submit).body.job.state, 'queued')
  assert.equal(f.chats.tasks.list().length, 2)
  f.queue.stop()
  const queue = backgroundJobs({ runtime: f.runtime, chats: f.chats, store: f.chats.tasks, rust: true })
  try {
    await queue.ready
    const { requestId } = request
    assert.equal(queue.request({ action: 'events', requestId }).body.job.state, 'paused')
    assert.equal(queue.request({ action: 'resume', requestId, confirm: true }).status, 409)
    assert.equal(queue.request({ action: 'remove', requestId: source.requestId }).status, 409)
    assert.equal(queue.request({ action: 'cancel', requestId }).status, 200)
    assert.equal(queue.request({ action: 'remove', requestId: source.requestId }).status, 200)
    assert.equal(f.calls.length, 1)
  } finally {
    queue.stop()
  }
})

test('Rust policy and standalone compatibility agree on branch evidence and every status', async (t) => {
  const f = await fixture(t)
  const check = (input) => {
    const legacy = localControl(input)
    assert.deepEqual(f.chats.tasks.control(input), { previous: null, ...legacy }, JSON.stringify(input))
  }
  for (const state of [
    'running',
    'queued',
    'unknown',
    'paused',
    'completed',
    'needs_input',
    'failed',
    'cancelled',
  ]) {
    check({ type: 'cancel', state })
    const rows = [
      { state, dependent: false },
      { state: 'paused', dependent: false },
      { state, dependent: true },
    ]
    for (const index of [0, 1]) {
      check({ type: 'remove', rows, index })
      for (const available of [true, false])
        check({ type: 'resume', rows, index, confirmed: true, available })
    }
    for (const operation of ['other', 'run', 'create', 'edit']) {
      for (const explicit of [null, 0, 1]) {
        for (const attached of [false, true])
          check({
            type: 'submit',
            operation,
            explicit,
            attached,
            rows: [
              { state, operation: 'create', matches: true },
              { state, operation: 'edit', matches: false },
            ],
          })
      }
    }
  }
  const input = {
    type: 'submit',
    operation: 'edit',
    attached: false,
    explicit: null,
    rows: [{ state: 'queued', operation: 'create', matches: true }],
  }
  const response = await withCore(t.signal, (send) => send({ type: 'queue_control', input }))
  assert.deepEqual(response, { type: 'controlled', decision: f.chats.tasks.control(input) })
  assert.equal(f.chats.tasks.list().length, 0)
})
