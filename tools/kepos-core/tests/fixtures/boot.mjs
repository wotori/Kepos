// Test the real Rust queue through HTTP. Only inference is synthetic.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { browser } from './browser.mjs'

export async function boot(home, calls) {
  const app = await browser(home, async (_model, messages, signal, emit, limit) => {
    if (limit === 32) return emit('Тест очереди')
    const question = messages.at(-1).content
    calls.push(question)
    emit('Ответ ')
    if (question === 'interrupt') {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      return
    }
    emit(question)
  })
  const { origin, hash } = new URL(app.url)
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
      model: 'ollama:fixture',
      replyLength: 'short',
      thinking: false,
    }
    const path = id ? (await post('/read', { id, branch })).turns.map((row) => row.id) : []
    await post('/jobs', { action: 'submit', request, path })
    for (let i = 0; i < 200; i++) {
      const row = (await jobs()).find((job) => job.requestId === requestId)
      if (question === 'interrupt' ? calls.includes(question) : row?.state === 'completed') return row
      assert.ok(['queued', 'running'].includes(row?.state), row?.state)
      await delay(20)
    }
    assert.fail('owner did not process request')
  }
  let stopped = false
  async function stop(crash = false) {
    if (stopped) return
    stopped = true
    assert.deepEqual(await app.stop(crash), crash ? [null, 'SIGKILL'] : [0, null])
  }
  return { post, jobs, submit, stop }
}
