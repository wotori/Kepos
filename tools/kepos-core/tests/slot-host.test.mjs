// Real FD inheritance and process lifetime. No HTTP, SQLite or model requests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOwnerCore } from '../../qwen-runner/kepos/core-slot.mjs'
import { CoreTransportError } from '../../qwen-runner/kepos/core-wire.mjs'

const options = { timeout: 30000, skip: !['darwin', 'linux'].includes(process.platform) }
const unexpected = () => assert.fail('Unexpected slot state')

async function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'kepos-fd-'))
  const dir = join(base, 'profile')
  const children = []
  const a = createOwnerCore(dir, (...args) => {
    const child = spawn(...args)
    children.push(child)
    return child
  })
  const b = createOwnerCore(dir)
  t.after(() => {
    a.stop()
    b.stop()
    rmSync(base, { recursive: true, force: true })
  })
  await a.checkCore()
  await b.checkCore()
  return { a, b, base, dir, children }
}

test(
  'independent fd 3 opens contend without creating files or releasing another channel',
  options,
  async (t) => {
    const { a, b, base, dir } = await fixture(t)
    await a.slot.run(t.signal, unexpected, async () => {
      assert.equal(await b.slot.busy(), true)
      await a.withCore(t.signal, async (send) =>
        assert.deepEqual(await send({ type: 'acquire_slot' }), { type: 'slot_busy' }),
      )
      assert.equal(await b.slot.busy(), true)
      assert.deepEqual(readdirSync(dir), [])
    })
    assert.equal(await b.slot.busy(), false)
    await assert.rejects(
      b.slot.run(t.signal, unexpected, () => {
        throw Error('provider failed')
      }),
      /provider failed/,
    )
    assert.equal(await a.slot.busy(), false)
    const link = join(base, 'link')
    symlinkSync(dir, link)
    const alias = createOwnerCore(link)
    t.after(() => alias.stop())
    await assert.rejects(alias.checkCore(), CoreTransportError)
  },
)

test('interrupted owner keeps the model until cancellation has unwound', options, async (t) => {
  const { a, b } = await fixture(t)
  const stop = new AbortController()
  await a.slot.run(stop.signal, unexpected, async (op) => {
    stop.abort()
    assert.equal(op.aborted, true)
    assert.equal(await b.slot.busy(), true)
  })
  assert.equal(await b.slot.busy(), false)
})

test('status polls do not reserve a free model across requests', options, async (t) => {
  const { a, b } = await fixture(t)
  let calls = 0
  for (let i = 0; i < 100; i++) {
    assert.deepEqual(await Promise.all([a.slot.busy(), a.slot.busy(), b.slot.busy()]), [false, false, false])
    await Promise.all([
      a.slot.busy(),
      b.slot.run(t.signal, unexpected, () => {
        calls++
      }),
    ])
  }
  assert.equal(calls, 100)
})

test(
  'kernel releases a killed owner and a replacement cannot steal the other profile lock',
  options,
  async (t) => {
    const { a, b, children } = await fixture(t)
    let interrupted
    await assert.rejects(
      a.slot.run(t.signal, unexpected, async (op) => {
        interrupted = op
        assert.equal(await b.slot.busy(), true)
        children[0].kill('SIGKILL')
        await new Promise((resolve) => op.addEventListener('abort', resolve, { once: true }))
      }),
      CoreTransportError,
    )
    assert.equal(interrupted.aborted, true)
    await b.slot.run(t.signal, unexpected, async () => {
      assert.equal(await a.slot.busy(), true)
      assert.equal(children.length, 2)
    })
    assert.equal(await a.slot.busy(), false)
  },
)
