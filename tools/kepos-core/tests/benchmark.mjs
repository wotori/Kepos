// Time the real SQLite and loopback HTTP path with a deterministic provider.
// No personal profile, resident model, browser or access to remote services.
import { start } from '../../qwen-runner/web/tests/browser/server.mjs'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

const app = await start()
try {
  const size = 120
  for (let i = 0; i < size; i++) app.seed(150, 'История ' + i)
  const id = app.seed(40, 'Замеры')
  let path = app.read(id).turns.map((t) => t.id)
  const measure = async (label, run) => {
    const samples = []
    for (let i = 0; i < 10; i++) {
      const t = performance.now()
      await run(i)
      samples.push(performance.now() - t)
    }
    samples.sort((a, b) => a - b)
    console.log(label, 'ms · p50', samples[4].toFixed(2), 'max', samples[9].toFixed(2))
  }
  await measure('/sessions', async () => {
    assert.equal((await app.post('/sessions', {}))[0].chats.length, size + 1)
  })
  await measure('/read', async () => {
    assert.equal((await app.post('/read', { id, branch: 'root' }))[0].turns.length, 40)
  })
  await measure('/send · mock Ollama', async (i) => {
    const result = (
      await app.post('/send', {
        id,
        path,
        branch: 'root',
        model: 'ollama:fixture',
        requestId: randomUUID(),
        question: 'Тест ' + i,
      })
    ).at(-1)
    assert.equal(result.id, id)
    path.push(result.turn)
  })
  assert.equal(app.read(id).turns.length, 50)
} finally {
  await app.stop()
}
