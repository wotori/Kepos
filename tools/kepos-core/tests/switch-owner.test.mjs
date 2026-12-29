// Reopen a profile in separate Rust processes. A crash may leave a
// paused question. A confirmed answer must survive and no question may replay.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { boot } from './fixtures/boot.mjs'

test(`restart the owner twice with a fork and an interrupted job`, { timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/kp-')
  const calls = []
  let host
  t.after(async () => {
    try {
      await host?.stop()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  host = await boot(home, calls)
  const { id, turn } = await host.submit('', 'root', 'начало')
  const anchor = { id, branch: 'root', at: turn, side: 'answer', start: 0, quote: 'Ответ' }
  await host.post('/note', { ...anchor, text: '💡 发现', insight: true })
  const { branch } = await host.post('/branch', { ...anchor, title: 'Подветка' })
  const before = await host.post('/tree/export', { id })
  await host.stop()
  host = await boot(home, calls)
  assert.deepEqual(await host.post('/tree/export', { id }), before)
  const forked = await host.submit(id, branch, '分支')
  const after = await host.post('/tree/export', { id })
  const interrupted = await host.submit(id, branch, 'interrupt')
  await host.stop(true)

  host = await boot(home, calls)
  const jobs = await host.jobs()
  assert.equal(jobs.find((j) => j.requestId === interrupted.requestId)?.state, 'paused')
  assert.equal(jobs.find((j) => j.requestId === forked.requestId)?.turn, forked.turn)
  assert.deepEqual(await host.post('/tree/export', { id }), after)
  await host.submit(id, 'root', 'продолжение')
  for (const [which, questions] of [
    ['root', ['начало', 'продолжение']],
    [branch, ['начало', '分支']],
  ]) {
    const view = await host.post('/read', { id, branch: which })
    assert.deepEqual(
      view.turns.map((turn) => turn.question),
      questions,
    )
    assert.equal(view.notes[0].insight, true)
  }
  assert.deepEqual(calls, [
    'начало',
    'Цитата из беседы для уточнения: «Ответ»\n\n分支',
    'interrupt',
    'продолжение',
  ])
})
