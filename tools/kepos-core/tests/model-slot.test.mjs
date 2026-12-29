// Separate Rust hosts and SQLite connections. The synthetic provider owns
// the slot until the test finishes its concurrent reads and submissions.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { terminalBridge } from '../../qwen-runner/kepos/terminal.mjs'
import { inviteGuest } from '../../qwen-runner/guest.mjs'
import { conversationServer } from '../../qwen-runner/talk.mjs'

const model = 'llama'
const held = 'Долгий ответ'

async function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'kepos-slot-'))
  const dir = join(base, 'owner')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const calls = []
  const memory = {
    // A resident llama also prevents a real load if admission regresses.
    snapshot: async () => ({ rows: [{ id: model, engine: model }] }),
    release: async () => calls.push('release'),
  }
  async function generate(_model, messages, signal, emit) {
    const question = messages.at(-1).content
    calls.push(question)
    if (question === held) {
      entered.resolve()
      await release.promise
      signal.throwIfAborted()
    }
    emit('Ответ')
  }
  const invite = (args) =>
    inviteGuest({
      ...args,
      network: { address: '127.0.0.1', netmask: '255.0.0.0' },
      models: async () => [{ id: model }],
      qr: async () => '',
    })
  const app = conversationServer(dir, generate, '', memory, invite, async () => [], null, dir, true, true)
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const { origin, hash } = new URL(app.url())
  const bridges = []
  let pending
  t.after(async () => {
    release.resolve()
    await pending?.catch(() => {})
    for (const bridge of bridges) bridge.close()
    await new Promise((resolve) => {
      app.server.close(resolve)
      app.server.closeAllConnections()
    })
    rmSync(base, { recursive: true, force: true })
  })
  function terminal(path) {
    const bridge = terminalBridge(path, { rust: true, generate, memory })
    bridges.push(bridge)
    return (route, data = {}) => bridge.request(route, data, t.signal, () => {})
  }
  async function web(route, data = {}, status = 200) {
    const response = await fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': hash.slice(1) },
      body: JSON.stringify(data),
    })
    const body = await response.text()
    assert.equal(response.status, status, route)
    return JSON.parse(body.trim().split('\n').at(-1))
  }
  async function hold(client) {
    pending = client('/send', { model, question: held })
    await Promise.race([entered.promise, pending.then(() => assert.fail('Provider did not start'))])
    return () => {
      release.resolve()
      return pending
    }
  }
  async function enqueue(question, group) {
    const request = {
      requestId: randomUUID(),
      id: '',
      branch: 'root',
      protocol: 1,
      model,
      question,
      selection: { mode: 'chat' },
      thinking: false,
    }
    const { job } = await web('/jobs', { action: 'submit', request, group })
    assert.equal(job.state, 'queued')
    return job
  }
  async function wait(job, state) {
    for (let i = 0; i < 500; i++) {
      const current = await web('/jobs', { action: 'events', requestId: job.requestId })
      if (current.job.state === state) return current
      if (!['queued', 'running'].includes(current.job.state)) assert.equal(current.job.state, state)
      await delay(10)
    }
    assert.fail('Timed out waiting for job state ' + state)
  }
  return {
    web,
    tui: terminal(dir),
    independent: () => terminal(join(base, 'other')),
    reconnect: () => terminal(dir),
    release: () => release.resolve(),
    hold,
    calls,
    enqueue,
    wait,
  }
}

test(
  'a second terminal can observe a disconnected web job, reconnect and open its only receipt',
  { timeout: 30000 },
  async (t) => {
    const { web, tui, enqueue, wait, release, reconnect, independent, calls } = await fixture(t)
    const list = async (client) => (await client('/jobs', { action: 'list' })).jobs
    const first = await enqueue(held)
    await wait(first, 'running')
    const next = await enqueue('Следом')
    const initial = await list(tui)
    assert.deepEqual(
      initial.map(({ state, question }) => [state, question]),
      [
        ['running', held],
        ['queued', next.question],
      ],
    )
    for (const entry of initial)
      assert.deepEqual(Object.keys(entry).sort(), ['mode', 'model', 'question', 'state', 'updatedAt'])
    assert.deepEqual(await list(independent()), [])
    const other = reconnect()
    assert.deepEqual(await list(other), initial)
    assert.equal((await web('/jobs', { action: 'events', requestId: first.requestId })).job.state, 'running')
    release()
    const { job } = await wait(first, 'completed')
    await wait(next, 'completed')
    const saved = (await list(other)).find((entry) => entry.question === held)
    assert.equal(saved.state, 'completed')
    assert.equal(saved.id, job.id)
    assert.equal(saved.turn, job.turn)
    const view = await other('/read', { id: saved.id, branch: saved.branch })
    assert.equal(view.turns.length, 1)
    assert.equal(view.turns[0].id, saved.turn)
    assert.deepEqual(calls, [held, next.question])
    await web('/delete', { id: saved.id, confirm: true })
    assert.deepEqual(
      (await list(tui)).map((entry) => entry.question),
      [next.question],
    )
  },
)

test('a guest of the web host shares only admission with the terminal', { timeout: 30000 }, async (t) => {
  const { web, tui, hold, calls } = await fixture(t)
  const { url } = await web('/guest', { action: 'open', model })
  const { origin, hash } = new URL(url)
  const guest = (route, key, data = {}) =>
    fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Guest': key },
      body: JSON.stringify(data),
    })
  const { session } = await (await guest('/join', hash.slice(1))).json()
  const finish = await hold(tui)
  const question = 'Вопрос гостя'
  assert.equal((await guest('/send', session, { question })).status, 409)
  assert.deepEqual(calls, [held])
  await finish()
  const result = await guest('/send', session, { question })
  assert.equal(result.status, 200)
  assert.match(await result.text(), /Ответ/)
  assert.deepEqual(calls, [held, question])
  assert.deepEqual((await (await guest('/state', session)).json()).turns, [{ question, answer: 'Ответ' }])
  assert.equal((await tui('/memory')).busy, false)
})

test(
  'terminal generation blocks web model actions but not reads or queued work',
  { timeout: 30000 },
  async (t) => {
    const { web, tui, hold, calls, enqueue, wait } = await fixture(t)
    const { id } = await web('/tree/import', {
      format: 'kepos.tree/v1',
      title: 'История',
      branches: [],
      turns: ['Реки', 'Озёра'].map((question, i) => ({
        id: 't' + i,
        branch: 'root',
        question,
        answer: 'Ответ',
      })),
    })
    const finish = await hold(tui)
    assert.equal((await web('/memory')).busy, true)
    const request = await enqueue('Из очереди')
    await web('/send', { model, question: 'Второй запрос' }, 409)
    await web('/release', { id: model, key: 'fake', confirm: true }, 409)
    await web('/load', { id: 'fake' }, 409)
    await web('/reflect', { id, model }, 409)
    assert.equal((await web('/read', { id })).turns.length, 2)
    await wait(request, 'queued')
    assert.deepEqual(calls, [held])
    await finish()
    const { job } = await wait(request, 'completed')
    assert.deepEqual(calls, [held, request.question])
    assert.equal((await tui('/read', { id: job.id })).turns[0].id, job.turn)
    assert.equal((await web('/memory')).busy, false)
  },
)

test(
  'cancelling while a terminal holds the slot never starts the cancelled branch',
  { timeout: 30000 },
  async (t) => {
    const { web, tui, hold, calls, enqueue, wait } = await fixture(t)
    const finish = await hold(tui)
    const group = randomUUID()
    const first = await enqueue('Снять', group)
    const next = await enqueue('Дождаться подтверждения', group)
    const other = await enqueue('Независимая беседа')
    await web('/jobs', { action: 'cancel', requestId: first.requestId })
    await wait(first, 'cancelled')
    await wait(next, 'paused')
    await finish()
    await wait(other, 'completed')
    const { events } = await wait(first, 'cancelled')
    assert.deepEqual(
      events.map((e) => e.state),
      ['queued', 'cancelled'],
    )
    await wait(next, 'paused')
    assert.deepEqual(calls, [held, other.question])
  },
)

test(
  'web blocks only the terminal sharing its history and releases the slot on completion',
  { timeout: 30000 },
  async (t) => {
    const { web, tui, independent, hold, calls } = await fixture(t)
    const finish = await hold(web)
    assert.equal((await tui('/memory')).busy, true)
    assert.equal((await tui('/send', { model, question: 'Пересечение' })).status, 409)
    const other = independent()
    assert.equal((await other('/memory')).busy, false)
    assert.deepEqual(await other('/send', { model, question: 'Отдельный профиль' }), {})
    const { id } = await finish()
    assert.equal((await tui('/memory')).busy, false)
    assert.deepEqual(await tui('/send', { id, model, question: 'Продолжение' }), {})
    assert.deepEqual(calls, [held, 'Отдельный профиль', 'Продолжение'])
    assert.equal((await web('/read', { id })).turns.length, 2)
  },
)
