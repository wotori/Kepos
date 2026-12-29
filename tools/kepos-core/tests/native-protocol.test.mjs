import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { browser, records } from './fixtures/browser.mjs'

async function open(t, generate) {
  const home = mkdtempSync('/tmp/kp-')
  const owner = await browser(home, generate)
  const db = records(home)
  t.after(async () => {
    db.close()
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  })
  return { owner, db }
}

const send = () => ({
  model: 'ollama:fixture',
  path: [],
  question: 'Продолжи рассказ',
  requestId: randomUUID(),
})

test('in-flight memory discovery cannot block a foreground question', { timeout: 15000 }, async (t) => {
  const { owner, db } = await open(t, (_, messages, signal, emit) => emit('Готово'))
  const hold = owner.holdProbe()
  const pending = owner.post('/memory', {})
  try {
    await hold.started
    const reply = (await owner.post('/send', send())).at(-1)
    assert.equal(db.read(reply.id).turns[0].answer, 'Готово')
  } finally {
    hold.release()
    await pending
  }
})

test('two length stops produce one receipt and one turn even after HTTP replay', async (t) => {
  const parts = ['Первая часть.', ' Вторая часть.', ' Итог.']
  const requests = []
  const { owner, db } = await open(t, (_, messages, signal, emit, limit) => {
    if (limit === 32) return emit('Рассказ')
    const index = requests.push(messages.at(-1).content) - 1
    emit(parts[index])
    return { finishReason: index < 2 ? 'length' : 'stop' }
  })
  const body = send()
  const receipt = (await owner.post('/send', body)).at(-1)
  assert.equal(receipt.energy.generation.calls.length, 3)
  assert.equal(receipt.energy.generation.stop, 'stop')
  assert.match(requests[1], /Первая часть/)
  assert.match(requests[2], /Вторая часть/)
  const replay = await owner.post('/send', body)
  assert.equal(replay.at(-1).turn, receipt.turn)
  assert.equal(replay[0].text, parts.join(''))
  const status = (await owner.post('/receipt', { requestId: body.requestId }))[0]
  assert.equal(status.state, 'saved')
  assert.equal(status.result.turn, receipt.turn)
  await assert.rejects(owner.post('/send', { ...body, question: 'другой вопрос' }), /409/)
  assert.equal(requests.length, 3)
  assert.equal(db.count(), 1)
  assert.deepEqual(
    db.read(receipt.id).turns.map((turn) => turn.answer),
    [parts.join('')],
  )
})
