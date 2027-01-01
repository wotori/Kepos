// Real owner HTTP and SQLite with a deterministic local provider. No personal data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { browser } from './fixtures/browser.mjs'

const model = 'ollama:fixture'
const send = (question) => ({
  requestId: randomUUID(),
  model,
  question,
  path: [],
  assistant: true,
})
async function fixture(t) {
  const home = mkdtempSync('/tmp/kp-')
  const calls = []
  let owner,
    interrupt = false
  const start = async () => {
    owner = await browser(home, async (_, messages, signal, emit, limit, progress, schema) => {
      calls.push({ messages, schema, limit })
      if (schema) {
        if (interrupt) throw Error('offline')
        emit(
          JSON.stringify(
            messages.at(-1).content.includes('люблю')
              ? { key: 'формат', value: 'буллеты' }
              : { key: '', value: '' },
          ),
        )
      } else emit('Готово')
    })
    owner.resident()
  }
  await start()
  t.after(async () => {
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  })
  const post = (path, data) => owner.post(path, data).then((r) => r.at(-1))
  const studio = (action, args = {}) => post('/studio', { action, ...args })
  const until = async (predicate) => {
    for (let i = 0; i < 120; i++) {
      const data = await studio('overview')
      if (predicate(data)) return data
      await sleep(30)
    }
    assert.fail(JSON.stringify(await studio('overview')))
  }
  return {
    calls,
    post,
    studio,
    until,
    offline(v) {
      interrupt = v
    },
    async restart() {
      await owner.stop()
      await start()
    },
  }
}

test('studio persists pinned proposals across restart, recalls only confirmed preferences and respects source deletion', async (t) => {
  const { post, studio, until, calls, restart } = await fixture(t)
  assert.equal((await post('/catalog', {})).studio, true)
  const { personal, versions } = await studio('overview')
  assert.deepEqual(versions, [personal])
  assert.equal(
    (
      await studio('publish', {
        baseRevision: 1,
        graph: { ...personal, on: 'npc.turn' },
      })
    ).issue,
    'graph',
  )
  const request = send('Я люблю списки')
  const receipt = await post('/send', request)
  const pending = await until((d) => d.memory.length === 1)
  const [run] = pending.runs
  assert.equal(run.status, 'waiting')
  assert.equal(run.turn, receipt.turn)
  assert.equal((await studio('pending')).pending, 1)
  assert.equal(calls.length, 2)
  assert.equal((await post('/send', request)).turn, receipt.turn)
  assert.equal(calls.length, 2)
  const next = structuredClone(personal)
  next.nodes.find((n) => n.kind === 'chat.reply').prompt = 'Сначала пример.'
  assert.equal((await studio('publish', { graph: next, baseRevision: 1 })).versions[0].revision, 2)
  assert.equal((await studio('publish', { graph: next, baseRevision: 1 })).issue, 'revision')
  await restart()
  const ref = { id: pending.memory[0].id, revision: 1 }
  const approved = await studio('approve', ref)
  assert.equal(approved.memory[0].status, 'approved')
  assert.equal(approved.runs[0].status, 'completed')
  const saved = await studio('trace', { runId: run.id })
  assert.deepEqual(saved.graph, personal)
  assert.equal(saved.events.filter((e) => e.outcome === 'saved').length, 1)
  assert.ok(!JSON.stringify(saved.events).includes('буллеты'))
  const last = saved.events.at(-1)
  assert.deepEqual((await studio('trace', { runId: run.id, after: last.seq - 1 })).events, [last])
  await restart()
  const question = 'Как объяснить пример?'
  await post('/temporary', { model, question, turns: [] })
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /буллеты/)
  await post('/send', { requestId: randomUUID(), model, question, path: [] })
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /буллеты/)
  const fresh = await post('/send', send(question))
  const ready = await until((d) => d.runs.find((r) => r.turn === fresh.turn)?.status === 'completed')
  const parent = ready.runs.find((r) => r.turn === fresh.turn)
  assert.equal(parent.revision, 2)
  assert.match(JSON.stringify(calls.at(-2).messages), /буллеты/)
  assert.match(JSON.stringify(calls.at(-2).messages), /Сначала пример/)
  assert.doesNotMatch(JSON.stringify(calls.at(-1).messages), /буллеты/)
  const opts = { parentRunId: parent.id, graph: personal, question, model }
  const count = calls.length
  const trial = await studio('trial', opts)
  assert.equal(trial.trial.reply, 'Готово')
  assert.equal(trial.runs[0].parentRunId, parent.id)
  assert.equal(trial.memory.length, 1)
  assert.match(JSON.stringify(calls.at(-1).messages), /буллеты/)
  assert.equal(calls.length, count + 1)
  assert.equal((await studio('trace', { runId: trial.trial.runId })).run.question, undefined)
  await post('/delete', { id: receipt.id, branch: 'root', confirm: true })
  const removed = await studio('overview')
  assert.equal(removed.memory.length, 0)
  assert.equal((await studio('trace', { runId: run.id })).issue, 'source')
  assert.equal((await studio('trial', opts)).issue, 'source')
  assert.equal(calls.length, count + 1)
  const restored = await studio('publish', {
    baseRevision: 2,
    graph: personal,
  })
  assert.deepEqual(restored.versions[0], { ...personal, revision: 3 })
})

test('paused extraction resumes the original graph without replaying the reply and rejection stays final', async (t) => {
  const { post, studio, until, calls, restart, offline } = await fixture(t)
  offline(true)
  const request = send('Я люблю формат списков')
  await post('/send', request)
  const {
    runs: [run],
  } = await until((d) => d.runs[0]?.status === 'paused')
  await restart()
  offline(false)
  await studio('resume', { runId: run.id })
  const pending = await until((d) => d.runs[0]?.status === 'waiting')
  assert.equal(calls.filter((c) => !c.schema).length, 1)
  const { id, revision } = pending.memory[0]
  const edited = await studio('edit', {
    id,
    revision,
    key: 'формат',
    value: 'пункты',
    project: null,
  })
  assert.equal(edited.memory[0].status, 'pending')
  assert.equal((await studio('approve', { id, revision })).issue, 'revision')
  const rejected = await studio('reject', { id, revision: revision + 1 })
  assert.equal(rejected.runs[0].status, 'completed')
  assert.deepEqual(rejected.memory, [])
  assert.equal((await studio('resume', { runId: run.id })).issue, 'source')
  await post('/send', request)
  assert.equal(calls.length, 3)
  assert.equal((await studio('pending')).pending, 0)
})

test('live studio shows only the foreground reply and cancels without launching extraction', async (t) => {
  const home = mkdtempSync('/tmp/kp-')
  const hold = Promise.withResolvers()
  let calls = 0
  const owner = await browser(home, async (_, messages, signal, emit, limit, progress) => {
    calls++
    progress.thinking('auxiliary')
    emit('Начало ответа')
    await Promise.race([hold.promise, sleep(5000, undefined, { ref: false })])
    if (!signal.aborted) emit(' и конец')
  })
  t.after(async () => {
    hold.resolve()
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  })
  owner.resident()
  const studio = (action, args = {}) => owner.post('/studio', { action, ...args }).then((r) => r[0])
  const request = owner.post('/send', { ...send('вопрос'), replyThinking: true }).catch(() => [])
  let live
  for (let i = 0; i < 100; i++) {
    const [run] = (await studio('overview')).runs
    if (run) {
      live = await studio('trace', { runId: run.id })
      if (live.run.reply) break
    }
    await sleep(20)
  }
  assert.equal(live.run.reply, 'Начало ответа')
  assert.doesNotMatch(JSON.stringify(live), /auxiliary/)
  assert.equal(live.events.at(-1).type, 'started')
  const runId = live.run.id
  assert.equal((await studio('cancel', { runId })).runs[0].status, 'cancelled')
  hold.resolve()
  await request
  const stopped = await studio('trace', { runId })
  assert.equal(stopped.run.status, 'cancelled')
  assert.equal(stopped.run.reply, undefined)
  assert.equal(calls, 1)
  assert.equal((await studio('pending')).pending, 0)
})

test('fork from the answer step keeps the original prefix, omits future turns and rejects mismatched paths', async (t) => {
  const { post, studio, until, calls } = await fixture(t)
  const first = await post('/send', send('Начало ветки'))
  await until((d) => d.runs[0]?.status === 'completed')
  const question = 'К чему это приводит?'
  const second = await post('/send', {
    ...send(question),
    id: first.id,
    path: [first.turn],
  })
  const {
    runs: [parent],
    personal,
  } = await until((d) => d.runs[0]?.turn === second.turn && d.runs[0].status === 'completed')
  const original = await studio('trace', { runId: parent.id })
  const fromSeq = original.events.find((e) => e.nodeId === 'answer' && e.type === 'started').seq
  const later = await post('/send', {
    ...send('Продолжение ветки'),
    id: first.id,
    path: [first.turn, second.turn],
  })
  await until((d) => d.runs[0]?.turn === later.turn && d.runs[0].status === 'completed')
  const graph = structuredClone(personal)
  graph.nodes.find((n) => n.id === 'answer').prompt = 'Сделай вывод.'
  const input = { graph, parentRunId: parent.id, fromSeq, question, model }
  const fork = await studio('trial', input)
  assert.ok(fork.trial?.reply)
  const { run, events } = await studio('trace', { runId: fork.trial.runId })
  assert.equal(run.fromSeq, fromSeq)
  assert.equal(events[0].nodeId, 'answer')
  const prompt = JSON.stringify(calls.at(-1).messages)
  assert.match(prompt, /Сделай вывод/)
  assert.match(prompt, /Начало ветки/)
  assert.doesNotMatch(prompt, /Продолжение ветки/)
  const before = calls.length
  assert.equal((await studio('trial', { ...input, fromSeq: fromSeq + 1 })).issue, 'revision')
  graph.nodes.find((n) => n.id === 'recall').limit = 1
  assert.equal((await studio('trial', input)).issue, 'revision')
  assert.equal(calls.length, before)
})

test('an aborted extractor cannot spend unbounded model calls or overwrite the saved reply', async (t) => {
  const { post, studio, until, calls, offline } = await fixture(t)
  offline(true)
  const reply = await post('/send', send('Я люблю быстрые ответы'))
  const {
    runs: [run],
  } = await until((d) => d.runs[0]?.status === 'paused')
  await studio('resume', { runId: run.id })
  await until((d) => d.runs[0]?.status === 'failed')
  assert.equal((await studio('resume', { runId: run.id })).issue, 'revision')
  assert.equal(calls.length, 3)
  assert.equal((await post('/read', { id: reply.id, branch: 'root' })).turns[0].answer, 'Готово')
})

test('a published condition selects a reply-only path, without reading or proposing memory', async (t) => {
  const { post, studio, until, calls } = await fixture(t)
  await post('/send', send('Я люблю короткие примеры'))
  const {
    memory: [item],
    personal: graph,
  } = await until((d) => d.memory.length > 0)
  await studio('approve', { id: item.id, revision: item.revision })
  graph.entry = 'route'
  graph.nodes.push(
    { id: 'route', kind: 'branch.contains', text: 'без профиля', next: { yes: 'quick', no: 'recall' } },
    { id: 'quick', kind: 'chat.reply', prompt: 'Одна фраза.', next: { delivered: 'end' } },
  )
  const published = await studio('publish', { graph, baseRevision: 1 })
  assert.equal(published.versions[0].revision, 2)
  await post('/send', send('БЕЗ ПРОФИЛЯ. Какие есть форматы?'))
  const {
    runs: [run],
  } = await studio('overview')
  assert.equal(run.status, 'completed')
  const { events } = await studio('trace', { runId: run.id })
  assert.deepEqual(
    events.filter((e) => e.type === 'finished').map((e) => e.nodeId),
    ['route', 'quick', 'end'],
  )
  assert.match(JSON.stringify(calls.at(-1)), /Одна фраза/)
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /буллеты/)
  assert.equal(calls.length, 3)
})
