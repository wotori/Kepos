import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { conversationServer } from '../talk.mjs'

const agent = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 2 }
// A job enters running before the history read. Wait for actual inference
// when asserting which provider calls were interrupted.
const streaming = ({ events }) => events.some((e) => e.type === 'delta')
function submit(question, group, options = {}) {
  return {
    action: 'submit',
    group,
    request: {
      protocol: 1,
      requestId: randomUUID(),
      id: '',
      branch: 'root',
      question,
      model: 'llama',
      thinking: true,
      selection: { mode: 'chat' },
      ...options,
    },
  }
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-jobs-http-'))
  let server, origin, token
  const calls = []
  const gates = new Map()
  async function generate(model, messages, signal, emit, limit, metrics, schema) {
    // A fork can prepend the selected quote to the first user prompt.
    const prompt = messages.at(-1).content.split('\n').at(-1)
    calls.push({ model, prompt, messages })
    if (schema?.properties.tool) emit(JSON.stringify({ tool: schema.properties.tool.enum[1] }))
    else if (schema?.properties.source) {
      const task = JSON.parse(prompt)
      const step = task.source === 'print(2)\n' ? 3 : task.source ? 2 : 1
      emit(JSON.stringify({ source: 'print(' + step + ')\n' }))
    } else {
      metrics.thinking?.('private')
      emit('start')
      if (gates.has(prompt)) {
        const { promise, resolve } = gates.get(prompt)
        signal.addEventListener('abort', resolve, { once: true })
        await promise
        signal.throwIfAborted()
      }
      emit(' finish')
    }
    return { finishReason: 'stop', usage: { input: 120, output: 12, estimated: false } }
  }
  async function stop() {
    if (!server) return
    server.stop()
    await new Promise((resolve) => {
      server.server.close(resolve)
      server.server.closeAllConnections()
    })
    server = undefined
  }
  async function start() {
    await stop()
    server = conversationServer(
      dir,
      generate,
      '',
      { snapshot: async () => ({ rows: [] }) },
      undefined,
      async () => [],
      null,
      dir,
      true,
      process.env.KEPOS_TEST_RUST === '1',
    )
    await new Promise((resolve) => server.server.listen(0, '127.0.0.1', resolve))
    const url = new URL(server.url())
    origin = url.origin
    token = url.hash.slice(1)
  }
  t.after(async () => {
    await stop()
    rmSync(dir, { recursive: true, force: true })
  })
  await start()
  // Closing the submitting HTTP connection must not abort the action.
  async function post(data, path = '/jobs', expected = 200, key = token) {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': key, Connection: 'close' },
      body: JSON.stringify(data),
    })
    assert.equal(res.status, expected)
    return res.json()
  }
  const action = (job, action, options, code) =>
    post({ action, requestId: job.request.requestId, ...options }, '/jobs', code)
  async function wait(job, state, ready = () => true) {
    let last
    for (let i = 0; i < 200; i++) {
      last = await action(job, 'events')
      if (last.job.state === state && ready(last)) return last
      await delay(10)
    }
    assert.fail(JSON.stringify(last))
  }
  function block(prompt) {
    const gate = Promise.withResolvers()
    gates.set(prompt, gate)
    return gate.resolve
  }
  return { dir, post, action, wait, start, calls, block }
}

test('authenticated queue survives tab disconnect, links new chat, replays a cursor and prunes deleted history', async (t) => {
  const { post, action, block, wait, calls, start } = await setup(t)
  const group = randomUUID()
  const finish = block('First')
  const first = submit('First', group)
  const second = submit('Second', group)
  await post(first, '/jobs', 403, 'invalid')
  await post({ action: 'list' }, '/jobs', 403, 'invalid')
  assert.deepEqual((await post({ action: 'list' })).jobs, [])
  assert.equal((await post(first)).job.state, 'queued')
  await post(first.request, '/turn', 409)
  await post(second)
  // The slot and history checks can finish after the job enters running.
  // Capture the cursor after the first actual token, before releasing the gate.
  const progress = await wait(first, 'running', streaming)
  assert.ok(progress.events.some((e) => e.type === 'delta' && e.text === 'start'))
  assert.doesNotMatch(JSON.stringify(progress), /private/)
  assert.equal((await action(second, 'events')).job.state, 'queued')
  assert.equal(calls.length, 1)
  finish()
  const { job } = await wait(second, 'completed')
  const cursor = await action(first, 'events', { after: progress.job.seq })
  assert.equal(cursor.reset, false)
  assert.equal(cursor.job.id, job.id)
  assert.equal(cursor.events[0].seq, progress.job.seq + 1)
  assert.deepEqual(cursor.job.execution, { mode: 'chat', outcome: 'completed' })
  assert.equal(calls[1].messages.at(-2).content, 'start finish')
  await start()
  assert.equal((await post(first)).job.state, 'completed')
  const view = await post({ id: job.id, branch: job.branch }, '/read')
  assert.deepEqual(
    view.turns.map((t) => t.question),
    ['First', 'Second'],
  )
  await post(
    { id: job.id, branch: job.branch, turn: job.turn, confirm: true, notes: [], last: false },
    '/delete-turn',
  )
  await action(second, 'events', {}, 404)
  assert.equal((await post({ action: 'list' })).jobs.length, 1)
  await post({ id: job.id, branch: 'root', confirm: true }, '/delete')
  await start()
  assert.deepEqual((await post({ action: 'list' })).jobs, [])
  assert.equal(calls.length, 2)
})

test('interrupted local work never restarts without a decision, then cancellation pauses queued followers', async (t) => {
  const { post, action, block, wait, start, calls } = await setup(t)
  const first = submit('Begin')
  await post(first)
  const {
    job: { id },
  } = await wait(first, 'completed')
  block('Interrupted')
  const second = submit('Interrupted', undefined, { id })
  const third = submit('Cancel me', undefined, { id })
  const last = submit('Continue', undefined, { id })
  block('Cancel me')
  await post(second)
  await wait(second, 'running', streaming)
  await post(third)
  await post(last)
  await start()
  await wait(second, 'unknown')
  await wait(third, 'paused')
  await wait(last, 'paused')
  await action(second, 'resume', { confirm: true }, 409)
  await action(third, 'resume', { confirm: true }, 409)
  await action(second, 'remove')
  await action(third, 'resume', {}, 400)
  await action(third, 'resume', { confirm: true })
  await wait(third, 'running', streaming)
  await action(third, 'cancel')
  await wait(third, 'cancelled')
  await wait(last, 'paused')
  await action(last, 'resume', { confirm: true })
  await wait(last, 'completed')
  const view = await post({ id, branch: 'root' }, '/read')
  assert.deepEqual(
    calls.map((c) => c.prompt),
    ['Begin', 'Interrupted', 'Cancel me', 'Continue'],
  )
  assert.deepEqual(
    view.turns.map((t) => t.question),
    ['Begin', 'Continue'],
  )
})

test('background agent edits use the exact receipt and persist only a redacted status', async (t) => {
  const { dir, post, block, wait, start, calls } = await setup(t)
  const group = randomUUID()
  const finish = block('Hold')
  const first = submit('Hold', group)
  const create = submit('Создай скрипт ~/demo.py без запуска', group, { selection: agent })
  const edit = submit('Доработай программу без запуска', group, { selection: agent })
  await post(first)
  await wait(first, 'running')
  await post(create)
  assert.equal((await post(edit)).job.dependsOn, create.request.requestId)
  finish()
  const result = await wait(edit, 'completed')
  assert.equal(result.job.execution.operation, 'edit')
  assert.doesNotMatch(JSON.stringify(result), /print\(|activeFile|command/)
  assert.equal(readFileSync(join(dir, 'demo.py'), 'utf8'), 'print(2)\n')
  assert.equal(JSON.parse(calls.at(-1).prompt).source, 'print(1)\n')
  await start()
  assert.equal((await post(edit)).job.state, 'completed')
  assert.equal((await post({ action: 'inspect' })).items.length, 0)
  assert.doesNotMatch(JSON.stringify(await post({ action: 'list' })), /print\(|activeFile|command/)
})

test('named follow-up uses the last unnamed edit even across an unrelated file and a chat', async (t) => {
  const { dir, post, block, wait, start, calls } = await setup(t)
  const group = randomUUID()
  const hold = submit('Hold', group)
  const release = block('Hold')
  await post(hold)
  await wait(hold, 'running')
  const task = (question) => submit(question, group, { selection: agent })
  const create = task('Создай скрипт ~/demo.py без запуска')
  const edit = task('Исправь его без запуска')
  const other = task('Создай скрипт ~/other.py без запуска')
  const final = task('Исправь ~/demo.py без запуска')
  await post(create)
  assert.equal((await post(edit)).job.dependsOn, create.request.requestId)
  await post(other)
  await post(submit('Создай скрипт ~/demo.py без запуска', group))
  assert.equal((await post(final)).job.dependsOn, edit.request.requestId)
  release()
  await wait(final, 'completed')
  assert.equal(JSON.parse(calls.at(-1).prompt).source, 'print(2)\n')
  assert.equal(readFileSync(join(dir, 'demo.py'), 'utf8'), 'print(3)\n')
  assert.equal(readFileSync(join(dir, 'other.py'), 'utf8'), 'print(1)\n')
  await start()
  assert.equal((await post(final)).job.dependsOn, edit.request.requestId)
  assert.equal((await post(final)).job.state, 'completed')
})

test('cutting a branch cancels its task and removes waiting descendants without stopping its parent', async (t) => {
  const { post, action, wait, calls, start, block } = await setup(t)
  const root = submit('Parent')
  await post(root)
  const {
    job: { id, turn },
  } = await wait(root, 'completed')
  const { branch } = await post(
    { id, branch: 'root', at: turn, side: 'question', start: 0, quote: 'Parent' },
    '/branch',
  )
  block('Child')
  const child = submit('Child', undefined, { id, branch })
  const follow = submit('Later', undefined, { id, branch })
  const parent = submit('Continue', undefined, { id })
  await post(child)
  await wait(child, 'running', streaming)
  await post(follow)
  await post(parent)
  await post({ id, branch, confirm: true }, '/delete')
  await action(child, 'events', {}, 404)
  await action(follow, 'events', {}, 404)
  await wait(parent, 'completed')
  await start()
  const { jobs } = await post({ action: 'list' })
  assert.deepEqual(
    jobs.map((j) => j.question),
    ['Parent', 'Continue'],
  )
  assert.deepEqual(
    calls.map((c) => c.prompt),
    ['Parent', 'Child', 'Continue'],
  )
})
