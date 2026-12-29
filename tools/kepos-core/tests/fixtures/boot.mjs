// Full Node host with an isolated profile, synthetic model and optional Rust core.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

export async function boot(home, mode, calls) {
  const child = fork(new URL('./switch-owner.mjs', import.meta.url), [mode], {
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
