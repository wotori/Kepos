import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { history } from '../history.mjs'
import { backgroundJobs } from './background-jobs.mjs'

const agent = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 2 }
const completed = { mode: 'chat', outcome: 'completed' }
const created = { mode: 'agent', operation: 'create', check: 'skipped', outcome: 'completed' }
const file = { name: '~/demo.py', version: 'a'.repeat(64) }
const submit = (question, patch = {}, opts = {}) => ({
  action: 'submit',
  request: {
    protocol: 1,
    requestId: randomUUID(),
    id: '',
    branch: 'root',
    model: 'llama',
    question,
    thinking: true,
    selection: { mode: 'chat' },
    ...patch,
  },
  ...opts,
})

async function until(condition) {
  for (let n = 0; n < 400; n++) {
    if (condition()) return
    await delay(5)
  }
  assert.fail('Timed out waiting for scheduler')
}

// Real transactions and turn IDs, with a controllable model slot. No model,
// workspace or external connection is used in this fixture.
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-jobs-'))
  let time = Date.now(),
    queue,
    chats
  const calls = []
  let active = 0
  const runtime = {
    occupied: () => !!runtime.busy || !!active,
    async foreground(route, request, signal, start, guard) {
      assert.equal(route, '/turn')
      assert.equal(active, 0)
      active++
      try {
        if (runtime.preflight) await runtime.preflight(request)
        if (!guard()) return { status: 409 }
        calls.push(request)
        const emit = start()
        emit({ type: 'thinking', thinking: 'private' })
        emit({ type: 'stage', stage: 'Проверяю…' })
        emit({ type: 'budget', budget: { calls: 1 } })
        const save = (execution = completed, activeFile) => {
          const saved = chats.begin(request).finish('answer', undefined, execution, request.requestId)
          runtime.beforeReceipt?.()
          emit({ type: 'delta', text: 'answer' })
          emit({ type: 'result', ...saved, activeFile, branch: request.branch })
        }
        if (runtime.run) await runtime.run({ request, save, emit, signal })
        else save()
        return { streamed: true }
      } finally {
        active--
      }
    },
  }
  function reboot() {
    queue?.stop()
    chats?.close()
    chats = history(dir)
    queue = backgroundJobs({ runtime, chats, store: chats.tasks, now: () => time })
  }
  reboot()
  t.after(() => {
    queue.stop()
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (data) => queue.request(data)
  const add = (message) => {
    const response = post(message)
    assert.equal(response.status, 200, JSON.stringify(response))
    return response.body.job
  }
  const list = () => post({ action: 'list' }).body.jobs
  const action = (type, job, opts) => post({ action: type, requestId: job.requestId, ...opts })
  const wait = async (job, state) => {
    const read = () => list().find((row) => row.requestId === job.requestId)
    await until(() => read()?.state === state)
    return read()
  }
  return {
    runtime,
    calls,
    post,
    add,
    list,
    action,
    wait,
    reboot,
    get queue() {
      return queue
    },
    get chats() {
      return chats
    },
    advance: (ms) => (time += ms),
  }
}

test('jobs pin mode, model, budgets and versions, link a new branch group, replay cursors and redact the log', async (t) => {
  const f = setup(t)
  const group = randomUUID()
  const msg = submit('Создай скрипт ~/demo.py без запуска', { selection: agent }, { group })
  const first = f.add(msg)
  assert.deepEqual(f.add(msg), first)
  assert.equal(f.post({ ...msg, request: { ...msg.request, model: 'other' } }).status, 409)
  const options = {
    selection: { ...agent },
    model: 'ollama:gemma',
    power: 'standard',
    replyLength: { mode: 'auto', tokens: 300 },
  }
  const edit = f.add(submit('Доработай программу без запуска', options, { group }))
  options.replyLength.tokens = 1800
  const discuss = f.add(submit('Почему так?', {}, { group }))
  assert.equal(edit.dependsOn, first.requestId)
  assert.equal(discuss.dependsOn, undefined)
  f.runtime.run = ({ request, save }) => {
    if (request.requestId === first.requestId) save(created, { ...file, command: 'python3 ~/demo.py' })
    else if (request.requestId === edit.requestId)
      save({ ...created, operation: 'edit' }, { ...file, version: 'b'.repeat(64) })
    else save()
  }
  const done = await f.wait(discuss, 'completed')
  assert.deepEqual(
    f.calls.map((row) => row.id),
    ['', done.id, done.id],
  )
  assert.deepEqual(f.calls[1].selection, { ...agent, target: file })
  assert.equal(f.calls[1].replyLength.tokens, 300)
  assert.equal(f.calls[1].model, 'ollama:gemma')
  assert.deepEqual(f.calls[2].selection, { mode: 'chat' })
  assert.equal(f.chats.edit('/read', done).turns.length, 3)
  assert.deepEqual(f.chats.tasks.recorded(done.requestId), {
    id: done.id,
    turn: done.turn,
    branch: 'root',
    execution: completed,
  })
  const events = f.action('events', first).body
  assert.equal(events.reset, false)
  assert.equal(events.events[0].seq, 1)
  assert.equal(events.events.at(-1).state, 'completed')
  assert.equal(
    events.events.some((row) => row.type === 'budget'),
    true,
  )
  assert.doesNotMatch(JSON.stringify(events), /private|command|activeFile/)
  assert.deepEqual(f.action('events', first, { after: 2 }).body.events, events.events.slice(2))
  assert.deepEqual(f.action('events', first, { after: events.job.seq }).body.events, [])
  assert.doesNotMatch(JSON.stringify(f.chats.tasks.list()), /private|command|budget|answer|activeFile/)
  f.reboot()
  assert.equal(f.action('events', first).body.reset, true)
  assert.equal(
    f.action('events', first).body.events.some((row) => row.type === 'result'),
    true,
  )
  assert.equal(f.add(msg).state, 'completed')
  assert.equal(f.action('remove', first).status, 200)
  assert.equal(f.post(msg).status, 409)
  assert.equal(f.calls.length, 3)
})

test('failed actions pause only their branch and never redirect an edit to another file', async (t) => {
  const f = setup(t)
  const group = randomUUID()
  const first = f.add(submit('Создай скрипт ~/demo.py без запуска', { selection: agent }, { group }))
  const edit = f.add(submit('Доработай программу без запуска', { selection: agent }, { group }))
  const chat = f.add(submit('Что произошло?', {}, { group }))
  const other = f.add(submit('Other conversation'))
  f.runtime.run = ({ request, save }) =>
    save(request.selection.mode === 'chat' ? completed : { ...created, outcome: 'failed' })
  await f.wait(first, 'failed')
  await f.wait(other, 'completed')
  assert.equal(f.calls.length, 2)
  assert.equal(f.action('resume', edit, { confirm: true }).status, 409)
  assert.equal(f.action('resume', chat, { confirm: true }).status, 409)
  assert.equal(f.action('remove', first).status, 409)
  assert.equal(f.action('cancel', edit).body.job.state, 'cancelled')
  assert.equal(f.action('resume', chat).status, 400)
  assert.equal(f.action('resume', chat, { confirm: true }).status, 200)
  const done = await f.wait(chat, 'completed')
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2].id, done.id)
})

test('a stale history at dispatch or after model preflight needs explicit confirmation', async (t) => {
  const f = setup(t)
  const { id } = f.chats.begin(submit('Original').request).finish('First')
  const change = () => f.chats.begin(submit('Other tab', { id }).request).finish('Second')
  const first = f.add(submit('Question', { id }))
  change()
  await f.wait(first, 'paused')
  assert.equal(f.calls.length, 0)
  f.runtime.preflight = change
  f.action('resume', first, { confirm: true })
  await f.wait(first, 'paused')
  assert.equal(f.calls.length, 0)
  f.runtime.preflight = undefined
  f.action('resume', first, { confirm: true })
  await f.wait(first, 'completed')
  assert.equal(f.calls.length, 1)
})

test('stop closes the write path immediately, recovers a committed turn and leaves followers awaiting confirmation', async (t) => {
  const f = setup(t)
  const group = randomUUID()
  const first = f.add(submit('One', {}, { group }))
  const second = f.add(submit('Two', {}, { group }))
  f.runtime.beforeReceipt = () => f.queue.stop()
  await until(() => f.chats.tasks.recorded(first.requestId))
  f.reboot()
  f.runtime.beforeReceipt = undefined
  const done = await f.wait(first, 'completed')
  const pending = await f.wait(second, 'paused')
  assert.equal(pending.id, done.id)
  assert.equal(f.calls.length, 1)
  f.action('resume', second, { confirm: true })
  await f.wait(second, 'completed')
  assert.equal(f.calls[1].id, done.id)
  assert.equal(f.chats.edit('/read', done).turns.length, 2)
})

test('cancel aborts running work and an interrupted job is never silently replayed after restart', async (t) => {
  const f = setup(t)
  const group = randomUUID()
  f.runtime.run = ({ signal }) =>
    new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
  const first = f.add(submit('One', {}, { group }))
  const second = f.add(submit('Two', {}, { group }))
  await f.wait(first, 'running')
  assert.equal(f.action('remove', first).status, 409)
  assert.equal(f.action('cancel', first).status, 200)
  await f.wait(first, 'cancelled')
  await f.wait(second, 'paused')
  f.action('resume', second, { confirm: true })
  await f.wait(second, 'running')
  const third = f.add(submit('Three', {}, { group }))
  f.reboot()
  await f.wait(second, 'unknown')
  await f.wait(third, 'paused')
  assert.equal(f.action('resume', second, { confirm: true }).status, 409)
  assert.equal(f.action('resume', third, { confirm: true }).status, 409)
  assert.equal(f.action('remove', second).status, 200)
  f.runtime.run = undefined
  f.action('resume', third, { confirm: true })
  await f.wait(third, 'completed')
  assert.equal(f.calls.length, 3)
})

test('bad submissions never occupy a model slot, the cursor reports evictions and expired records leave SQLite', async (t) => {
  const f = setup(t)
  for (const entry of [
    { action: 'submit' },
    { action: '__proto__' },
    { action: 'list', requestId: randomUUID() },
    submit(' ', {}),
    submit('Test', { selection: { mode: 'chat', target: file } }),
    submit('Test', { replyLength: { mode: 'auto', tokens: -1 } }),
    submit('Test', { power: 'unsupported' }),
    submit('Test', { file }),
    submit('Test', {}, { dependsOn: randomUUID() }),
    submit('Test', {}, { group: 'x' }),
    submit('Test', {}, { allowMultiple: true }),
  ])
    assert.equal(f.post(entry).status, 400)
  assert.equal(f.list().length, 0)
  f.runtime.run = ({ save, emit }) => {
    for (let i = 0; i < 200; i++) emit({ type: 'delta', text: 'typing' })
    save()
  }
  const first = f.add(submit('Question'))
  await f.wait(first, 'completed')
  const cursor = f.action('events', first).body
  assert.equal(cursor.reset, true)
  assert.equal(cursor.events.length, 128)
  assert.equal(f.action('events', first, { after: cursor.events[0].seq }).body.reset, false)
  assert.equal(f.action('events', first, { after: -1 }).status, 400)
  f.advance(7 * 24 * 60 * 60 * 1000)
  assert.equal(f.list().length, 0)
  assert.equal(f.chats.tasks.list().length, 0)
  assert.equal(f.chats.list().length, 1)
  assert.equal(f.calls.length, 1)
})

test('an externally deleted conversation cannot resurrect its queued or running tasks', async (t) => {
  const f = setup(t)
  const { id } = f.chats.begin(submit('Original').request).finish('Question')
  f.runtime.run = ({ signal }) =>
    new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
  const one = f.add(submit('Wait', { id }))
  f.add(submit('Then edit', { id }))
  await f.wait(one, 'running')
  f.chats.edit('/delete', { id, branch: 'root', confirm: true })
  assert.equal(f.list().length, 0)
  await until(() => !f.queue.busy())
  assert.equal(f.chats.tasks.list().length, 0)
  assert.equal(f.calls.length, 1)
})

test('a session restart never grants access to the previous file', async (t) => {
  const f = setup(t)
  const group = randomUUID()
  const first = f.add(submit('Создай скрипт ~/demo.py без запуска', { selection: agent }, { group }))
  f.runtime.run = ({ save }) => save(created, file)
  await f.wait(first, 'completed')
  const second = f.add(
    submit('Доработай программу', { selection: agent }, { group, dependsOn: first.requestId }),
  )
  const explicit = f.add(submit('Запусти его', { selection: { ...agent, target: file } }, { group }))
  f.reboot()
  await f.wait(second, 'paused')
  assert.equal(f.action('resume', second, { confirm: true }).status, 409)
  f.action('cancel', second)
  assert.equal(f.action('resume', explicit, { confirm: true }).status, 409)
  assert.equal(f.calls.length, 1)
})

test('an interrupted stream cannot reuse an event number already returned before restart', async (t) => {
  const f = setup(t)
  f.runtime.run = ({ emit, signal }) => {
    for (let i = 0; i < 20; i++) emit({ type: 'delta', text: 'private token' })
    return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
  }
  const job = f.add(submit('Question'))
  await f.wait(job, 'running')
  const before = f.action('events', job).body
  assert.equal(before.events.at(-1).text, 'private token')
  assert.doesNotMatch(JSON.stringify(f.chats.tasks.list()), /private token/)
  f.reboot()
  const after = f.action('events', job, { after: before.job.seq }).body
  assert.equal(after.reset, false)
  assert.equal(after.events[0].seq, before.job.seq + 1)
  assert.equal(after.events[0].state, 'unknown')
})

test('deleting a newly committed chat before scheduler acknowledgement also clears its unbound followers', async (t) => {
  const f = setup(t)
  const group = randomUUID()
  const first = f.add(submit('Question', {}, { group }))
  f.add(submit('Private follow-up', {}, { group }))
  f.runtime.beforeReceipt = () => f.queue.stop()
  await until(() => f.chats.tasks.recorded(first.requestId))
  const { id, turn } = f.chats.tasks.recorded(first.requestId)
  const rows = f.chats.tasks.list()
  assert.equal(rows[0].turn, turn)
  assert.deepEqual(
    rows.map((row) => row.id),
    [id, id],
  )
  f.chats.edit('/delete', { id, branch: 'root', confirm: true })
  assert.deepEqual(f.chats.tasks.list(), [])
  f.reboot()
  assert.deepEqual(f.list(), [])
  assert.equal(f.action('resume', first, { confirm: true }).status, 404)
  assert.equal(f.calls.length, 1)
})

test('polling and cancelling followers after commit cannot detach a job from its chat', async (t) => {
  const f = setup(t)
  const group = randomUUID()
  const first = f.add(submit('Question', {}, { group }))
  const next = f.add(submit('Private follow-up', {}, { group }))
  let observed
  f.runtime.beforeReceipt = () => {
    // The turn is durable but the scheduler still sees an unbound draft.
    f.action('events', first)
    f.action('cancel', next)
    observed = f.chats.tasks.list()
    f.queue.stop()
  }
  await until(() => observed)
  const { id, turn } = f.chats.tasks.recorded(first.requestId)
  assert.equal(observed[0].turn, turn)
  assert.deepEqual(
    observed.map((row) => row.id),
    [id, id],
  )
  f.chats.edit('/delete', { id, branch: 'root', confirm: true })
  assert.deepEqual(f.chats.tasks.list(), [])
})

test('removing a job from a second connection prevents resuming its paused snapshot', async (t) => {
  const f = setup(t)
  const first = f.add(submit('Question'))
  f.reboot()
  await f.wait(first, 'paused')
  f.chats.tasks.remove(first.requestId)
  assert.equal(f.action('resume', first, { confirm: true }).status, 404)
  assert.deepEqual(f.list(), [])
  assert.equal(f.calls.length, 0)
})
