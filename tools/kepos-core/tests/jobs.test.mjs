// Real owner SQLite and release Rust process. The model slot stays open
// until cancelled so each test can interrupt a precise journal boundary.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { history } from '../../qwen-runner/history.mjs'
import { backgroundJobs } from '../../qwen-runner/kepos/background-jobs.mjs'
import { observeJobs } from '../../qwen-runner/kepos/job-monitor.mjs'
import { conversationServer } from '../../qwen-runner/talk.mjs'

const completed = { mode: 'chat', outcome: 'completed' }
const agent = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 }
const create = 'Создай demo.py без запуска'
const created = { mode: 'agent', operation: 'create', outcome: 'completed', check: 'skipped' }

async function until(condition) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return
    await delay(5)
  }
  assert.fail('Timed out waiting for the owner scheduler')
}

async function fixture(t, run) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-core-jobs-'))
  const calls = []
  let chats, queue
  const runtime = {
    occupied: () => false,
    async foreground(route, request, signal, start, guard) {
      assert.equal(route, '/turn')
      assert.ok(guard())
      calls.push(request)
      const emit = start()
      emit({ type: 'delta', text: 'private-progress' })
      if (run) return run(chats, request, emit)
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      return { streamed: true }
    },
  }
  function stop() {
    queue?.stop()
    chats?.close()
    queue = chats = undefined
  }
  async function boot(duringRecovery) {
    stop()
    chats = history(dir, { rust: true })
    queue = backgroundJobs({ runtime, chats, store: chats.tasks, rust: true })
    if (duringRecovery) {
      assert.equal(queue.request({ action: 'list' }).status, 503)
      duringRecovery(chats)
    }
    await queue.ready
  }
  t.after(() => {
    stop()
    rmSync(dir, { recursive: true, force: true })
  })
  await boot()
  function post(data, status = 200) {
    const response = queue.request(data)
    assert.equal(response.status, status)
    return response.body
  }
  function add(question, group, selection = { mode: 'chat' }, id = '') {
    const request = {
      protocol: 1,
      requestId: randomUUID(),
      id,
      branch: 'root',
      question,
      model: 'fake',
      selection,
      thinking: false,
    }
    assert.equal(post({ action: 'submit', request, group }).job.state, 'queued')
    return request
  }
  function prepare(request) {
    const turn = chats.begin(request)
    chats.tasks.prepare(request.requestId, turn.destination, [
      { name: 'demo.py', before: null, after: 'private-source' },
    ])
    return turn
  }
  const events = ({ requestId }, after = 0) => post({ action: 'events', requestId, after })
  const idle = () => !queue.busy()
  return {
    dir,
    boot,
    stop,
    calls,
    add,
    post,
    prepare,
    events,
    idle,
    runtime,
    prune: (id, view) => queue.prune(id, view),
    get chats() {
      return chats
    },
  }
}

test('editing history while awaiting the slot pauses an unstarted job and invalidates admission', async (t) => {
  const f = await fixture(t)
  const { id } = f.chats
    .begin({ id: '', branch: 'root', model: 'fake', question: 'Earlier' })
    .finish('Answer')
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.runtime.queueTurn = async (_request, signal, _start, _guard, admit) => {
    started.resolve({ signal, admit })
    await release.promise
    return { status: 409, slotBusy: true }
  }
  const job = f.add('More', undefined, undefined, id)
  const { signal, admit } = await started.promise
  f.prune(id, { branch: 'root', branches: [], turns: [] })
  const paused = f.events(job).job.state
  release.resolve()
  await until(f.idle)
  assert.equal(signal.aborted, true)
  assert.equal(admit(), false)
  assert.equal(paused, 'paused')
  assert.equal(f.events(job).job.state, 'paused')
  assert.deepEqual(f.calls, [])
})

test('a saved turn wins over a lost acknowledgement, without starting the next request', async (t) => {
  const f = await fixture(t)
  const group = randomUUID()
  const first = f.add('First', group)
  const next = f.add('Next', group)
  await until(() => f.calls.length === 1)
  const saved = f.chats.begin(first).finish('private-answer', undefined, completed, first.requestId)
  // A client may observe progress after the commit but before acknowledgement.
  const before = f.events(first).job
  assert.equal(before.state, 'running')
  assert.equal(f.chats.tasks.list()[0].turn, saved.turn)
  const journal = f.chats.tasks.list()
  const { jobs } = await observeJobs(f.chats.tasks, t.signal)
  assert.deepEqual(
    jobs.map((entry) => [entry.state, entry.turn]),
    [
      ['queued', undefined],
      ['completed', saved.turn],
    ],
  )
  assert.deepEqual(f.chats.tasks.list(), journal)
  await f.boot()
  const after = f.events(first, before.seq)
  assert.equal(after.reset, false)
  assert.equal(after.events[0].seq, before.seq + 1)
  assert.equal(after.job.state, 'completed')
  assert.deepEqual(
    after.events.find((event) => event.type === 'result'),
    {
      type: 'result',
      requestId: first.requestId,
      branch: first.branch,
      seq: before.seq + 1,
      ...saved,
    },
  )
  assert.doesNotMatch(JSON.stringify(after), /private-/)
  const follower = f.events(next).job
  assert.equal(follower.id, saved.id)
  assert.equal(follower.state, 'paused')
  assert.ok(f.idle())
  assert.equal(f.calls.length, 1)
  f.post({ action: 'resume', requestId: next.requestId, confirm: true })
  await until(() => f.calls.length === 2)
  assert.equal(f.calls[1].id, saved.id)
  assert.equal(f.calls[1].requestId, next.requestId)
})

test('an interrupted request is unknown and cannot mask a pending file intent in its own queue', async (t) => {
  const f = await fixture(t)
  const group = randomUUID()
  const first = f.add('Interrupted', group)
  const pending = f.add(create, group, agent)
  const next = f.add('Next', group)
  await until(() => f.calls.length === 1)
  f.prepare(pending)
  await f.boot()
  for (const request of [first, pending]) {
    assert.equal(f.events(request).job.state, 'unknown')
    f.post({ action: 'resume', requestId: request.requestId, confirm: true }, 409)
  }
  assert.ok(f.chats.tasks.pending(pending.requestId))
  assert.equal(f.events(next).job.state, 'paused')
  f.post({ action: 'resume', requestId: next.requestId, confirm: true }, 409)
  assert.ok(f.idle())
  assert.equal(f.calls.length, 1)
})

test('a late commit or removal during native recovery takes precedence over the snapshot', async (t) => {
  const f = await fixture(t)
  const first = f.add('First')
  const removed = f.add('Removed')
  await until(() => f.calls.length === 1)
  await f.boot((chats) => {
    chats.begin(first).finish('private-answer', undefined, completed, first.requestId)
    chats.tasks.remove(removed.requestId)
  })
  assert.equal(f.events(first).job.turn, f.chats.tasks.recorded(first.requestId).turn)
  assert.equal(f.events(first).job.state, 'completed')
  f.post({ action: 'events', requestId: removed.requestId }, 404)
  assert.equal(f.calls.length, 1)
})

test('a pending write or committed receipt takes precedence over cancellation', async (t) => {
  const f = await fixture(t)
  for (const state of ['cancelled', 'unknown', 'completed']) {
    const request = f.add(create, undefined, agent)
    await until(() => f.calls.at(-1)?.requestId === request.requestId)
    const turn = state === 'cancelled' ? undefined : f.prepare(request)
    if (state === 'completed') turn.finish('private-answer', undefined, created, request.requestId)
    f.post({ action: 'cancel', requestId: request.requestId })
    await until(f.idle)
    assert.equal(f.events(request).job.state, state)
    assert.equal(f.chats.tasks.pending(request.requestId), state === 'unknown')
  }
  assert.equal(f.calls.length, 3)
})

test('a mismatched live result cannot lend its file to a dependent edit', async (t) => {
  const f = await fixture(t, (chats, request, emit) => {
    const saved = chats.begin(request).finish('private-answer', undefined, created, request.requestId)
    const activeFile = { name: 'demo.py', version: 'a'.repeat(64) }
    emit({ type: 'result', ...saved, turn: randomUUID(), branch: request.branch, activeFile })
    return { streamed: true }
  })
  const group = randomUUID()
  const first = f.add(create, group, agent)
  const edit = f.add('Исправь demo.py без запуска', group, agent)
  assert.equal(f.events(edit).job.dependsOn, first.requestId)
  await until(f.idle)
  const done = f.events(first).job
  assert.equal(done.state, 'completed')
  assert.equal(done.turn, f.chats.tasks.recorded(first.requestId).turn)
  assert.equal(f.events(edit).job.state, 'paused')
  assert.equal(f.calls.length, 1)
})

test('the first authenticated HTTP read waits for native reconciliation of a queued file intent', async (t) => {
  const f = await fixture(t)
  const request = f.add(create, undefined, agent)
  f.prepare(request)
  f.stop()
  const memory = { snapshot: async () => ({ rows: [] }) }
  let calls = 0
  const app = conversationServer(
    f.dir,
    async () => {
      calls++
    },
    '',
    memory,
    undefined,
    async () => [],
    null,
    f.dir,
    true,
    true,
  )
  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const { origin, hash } = new URL(app.url())
    const read = (key) =>
      fetch(origin + '/jobs', {
        method: 'POST',
        headers: { Origin: origin, 'X-Session': key },
        body: JSON.stringify({ action: 'events', requestId: request.requestId }),
      })
    const response = await read(hash.slice(1))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.job.state, 'unknown')
    assert.doesNotMatch(JSON.stringify(body), /private-source/)
    assert.equal((await read('invalid')).status, 403)
    assert.equal(calls, 0)
  } finally {
    app.stop()
    await new Promise((resolve) => {
      app.server.close(resolve)
      app.server.closeAllConnections()
    })
  }
})

test('a full branch chain survives restart without replay or automatic access to a file', async (t) => {
  const f = await fixture(t)
  f.runtime.occupied = () => true
  const group = randomUUID()
  const requests = [f.add(create, group, agent)]
  while (requests.length < 64) {
    const next = f.add('Исправь demo.py без запуска', group, agent)
    assert.equal(f.events(next).job.dependsOn, requests.at(-1).requestId)
    requests.push(next)
  }
  const last = requests.at(-1)
  const retry = { action: 'submit', request: last, group }
  f.post({ ...retry, request: { ...last, requestId: randomUUID() } }, 429)
  assert.equal(f.post(retry).job.requestId, last.requestId)
  await f.boot()
  const { jobs } = f.post({ action: 'list' })
  assert.equal(jobs.length, 64)
  assert.ok(jobs.every((job) => job.state === 'paused'))
  for (const { requestId } of requests.reverse()) {
    f.post({ action: 'cancel', requestId })
    f.post({ action: 'remove', requestId })
  }
  assert.deepEqual(f.chats.tasks.list(), [])
  assert.deepEqual(f.calls, [])
})
