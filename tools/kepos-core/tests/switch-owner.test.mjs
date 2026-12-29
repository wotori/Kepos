// Round-trip a profile between two real owners. A crash may leave an
// ambiguous result, but neither owner may run the request a second time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

async function boot(home, mode, calls) {
  const child = fork(new URL('./fixtures/switch-owner.mjs', import.meta.url), [mode], {
    env: { HOME: home, PATH: process.env.PATH },
    execArgv: process.execArgv.filter((arg) => arg === '--experimental-sqlite'),
  })
  const exited = once(child, 'exit')
  const ready = once(child, 'message')
  child.on('message', (data) => {
    if (data.question) calls.push(data.question)
  })
  const [first] = await Promise.race([ready, exited])
  assert.ok(first?.url, 'host failed to start')
  const { origin, hash } = new URL(first.url)
  async function post(route, data) {
    const response = await fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': hash.slice(1), 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10000),
    })
    assert.equal(response.status, 200, route)
    return response.json()
  }
  async function jobs() {
    return (await post('/jobs', { action: 'list' })).jobs
  }
  async function submit(id, branch, question) {
    const requestId = randomUUID()
    const request = {
      id,
      branch,
      question,
      requestId,
      protocol: 1,
      selection: { mode: 'chat' },
      model: 'llama',
      replyLength: 'short',
      thinking: false,
    }
    await post('/jobs', { action: 'submit', request })
    for (let i = 0; i < 200; i++) {
      const row = (await jobs()).find((job) => job.requestId === requestId)
      if (question === 'interrupt' ? calls.includes(question) : row?.state === 'completed') return row
      assert.ok(['queued', 'running'].includes(row?.state), row?.state)
      await delay(20)
    }
    assert.fail('owner did not process request')
  }
  async function stop(crash = false) {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (crash) child.kill('SIGKILL')
    else child.disconnect()
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      assert.deepEqual(await exited, crash ? [null, 'SIGKILL'] : [0, null])
    } finally {
      clearTimeout(timer)
    }
  }
  return { post, jobs, submit, stop }
}

for (const initial of ['legacy', 'native']) {
  const other = initial === 'native' ? 'legacy' : 'native'
  test(
    `switch ${initial} → ${other} → ${initial} with a fork and an interrupted job`,
    { timeout: 60000 },
    async (t) => {
      const home = mkdtempSync(join(tmpdir(), 'kepos-switch-'))
      const calls = []
      let host
      t.after(async () => {
        try {
          await host?.stop()
        } finally {
          rmSync(home, { recursive: true, force: true })
        }
      })
      host = await boot(home, initial, calls)
      const { id, turn } = await host.submit('', 'root', 'начало')
      const anchor = { id, branch: 'root', at: turn, side: 'answer', start: 0, quote: 'Ответ' }
      await host.post('/note', { ...anchor, text: '💡 发现', insight: true })
      const { branch } = await host.post('/branch', { ...anchor, title: 'Подветка' })
      const before = await host.post('/tree/export', { id })
      await host.stop()
      host = await boot(home, other, calls)
      assert.deepEqual(await host.post('/tree/export', { id }), before)
      const forked = await host.submit(id, branch, '分支')
      const after = await host.post('/tree/export', { id })
      const interrupted = await host.submit(id, branch, 'interrupt')
      await host.stop(true)

      host = await boot(home, initial, calls)
      const jobs = await host.jobs()
      assert.equal(jobs.find((j) => j.requestId === interrupted.requestId)?.state, 'unknown')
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
    },
  )
}
