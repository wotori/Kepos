import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMemoryBinary, localMemory } from '../../qwen-runner/kepos/local-memory.mjs'
import { CoreTransportError } from '../../qwen-runner/kepos/core-wire.mjs'
import { createOwnerCore } from '../../qwen-runner/kepos/core-slot.mjs'
import { conversationServer } from '../../qwen-runner/talk.mjs'

const proc = { pid: 4321, identity: 'a'.repeat(24), listener: true, trusted: true, name: 'qwen', rss: 700 }
const release = { id: 'llama', key: 'b'.repeat(24), confirm: true }
const permit = { type: 'stop_llama', identity: proc.identity }

test('memory executable refuses unknown fields, missing confirmation and process IDs before any release', () => {
  checkMemoryBinary()
  const file = fileURLToPath(new URL('../target/release/kepos-memory', import.meta.url))
  const command = { type: 'release', ...release }
  for (const input of [
    { ...command, pid: 1 },
    { ...command, confirm: false },
    { ...command, confirm: undefined },
    { ...command, processes: [proc] },
    { ...command, endpoint: 'server' },
    { type: 'unload_all' },
    'x'.repeat(262145),
  ]) {
    const res = spawnSync(file, ['stdio'], {
      input: JSON.stringify(input),
      env: {},
      timeout: 5000,
      encoding: 'utf8',
    })
    assert.equal(res.status, 1)
    assert.equal(res.stdout + res.stderr, '')
  }
})

test('only final, trusted, matching local process can be signaled; completion requires disappearance', async () => {
  let inspections = 0
  const pids = []
  const memory = localMemory({
    inspect: async () => (++inspections < 4 ? [proc] : []),
    request: async (data) => {
      assert.deepEqual(data, {
        type: 'release',
        ...release,
        processes: [{ identity: proc.identity, listener: true, trusted: true, name: 'qwen', rss: 700 }],
      })
      return permit
    },
    terminate: (pid) => pids.push(pid),
    wait: async () => {},
  })
  await memory.release({ ...release, pid: 999, processes: [], address: 'elsewhere' })
  assert.deepEqual(pids, [4321])
  assert.equal(inspections, 4)
})

test('every release refusal and process race fails closed without a second command', async () => {
  for (const [result, before, after] of [
    [permit, [], [proc]],
    [permit, [proc], []],
    [permit, [proc], [{ ...proc, pid: 9876 }]],
    [permit, [proc], [{ ...proc, identity: 'c'.repeat(24) }]],
    [permit, [proc], [{ ...proc, trusted: false }]],
    [permit, [proc], [proc, proc]],
    [permit, [proc], null],
    [{ ...permit, identity: 'f'.repeat(24) }, [proc], [proc]],
    [{ type: 'refused', reason: 'busy' }, [proc], [proc]],
    [{ type: 'released' }, [proc], [proc]],
    [null, [proc], [proc]],
  ]) {
    const samples = [before, after]
    let count = 0
    const memory = localMemory({
      inspect: async () => samples.shift(),
      terminate: () => assert.fail(),
      request: async () => {
        count++
        return result
      },
    })
    await assert.rejects(memory.release(release))
    assert.equal(count, 1)
  }
  let stopped = 0
  const memory = localMemory({
    inspect: async () => [proc],
    request: async () => permit,
    wait: async () => {},
    terminate: () => stopped++,
  })
  await assert.rejects(memory.release(release), /не подтверждена/)
  assert.equal(stopped, 1)
})

test('Ollama never takes the signal path and an explicit confirmation is mandatory', async () => {
  const sent = []
  const service = localMemory({
    inspect: async () => assert.fail(),
    terminate: () => assert.fail(),
    request: async (data) => {
      sent.push(data)
      return { type: 'released' }
    },
  })
  const request = { ...release, id: 'ollama:fixture' }
  await assert.rejects(service.release({ ...request, confirm: false }))
  assert.equal(sent.length, 0)
  await service.release({ ...request, pid: 444, keep_alive: 100 })
  assert.deepEqual(sent, [{ type: 'release', ...request, processes: null }])
})

test('the adapter preserves unknown memory values, reports failures and never treats malformed replies as approval', async () => {
  const rows = [
    {
      engine: 'llama',
      id: 'llama',
      key: release.key,
      name: 'Qwen',
      weights: 450,
      bytes: null,
      reason: 'unverified',
    },
    {
      engine: 'ollama',
      id: 'ollama:m',
      key: release.key,
      name: 'm',
      bytes: 800,
      weights: null,
      reason: null,
    },
  ]
  const service = localMemory({
    inspect: async () => {
      throw Error('not supported')
    },
    request: async (c) => {
      assert.equal(c.processes, null)
      return { type: 'snapshot', state: { rows, processes: false, ollama: 'online', llama: 'unknown' } }
    },
  })
  const state = await service.snapshot()
  assert.equal(state.rows[0].bytes, null)
  assert.equal(state.rows[0].weights, 450)
  assert.match(state.rows[0].reason, /подтвердить/)
  assert.equal(state.rows[1].reason, '')
  assert.equal('weights' in state.rows[1], false)
  assert.equal(state.processes, false)
  await assert.rejects(service.admission('ollama:m', 'automatic', false), CoreTransportError)
})

test('owner keeps release behind its session and confirmation, and checks memory before loading another model', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-native-memory-'))
  const commands = []
  const memory = localMemory({
    inspect: async () => [],
    request: async (command) => {
      commands.push(command)
      if (command.type === 'admit')
        return { type: 'admission', decision: command.purpose === 'load' ? 'occupied' : 'confirm' }
      return { type: 'refused', reason: 'stale' }
    },
  })
  const app = conversationServer(
    dir,
    () => assert.fail(),
    '',
    memory,
    undefined,
    async () => [],
    null,
    dir,
    true,
    true,
  )
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    app.stop()
    const done = new Promise((resolve) => app.server.close(resolve))
    app.server.closeAllConnections()
    await done
    rmSync(dir, { recursive: true, force: true })
  })
  const { origin, hash } = new URL(app.url())
  const post = (path, data, token = hash.slice(1)) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': token },
      body: JSON.stringify(data),
    })
  assert.equal((await post('/release', release, '')).status, 403)
  assert.equal((await post('/release', { ...release, confirm: false })).status, 400)
  const secondOwner = createOwnerCore(dir)
  try {
    await secondOwner.slot.run(
      t.signal,
      () => assert.fail('unexpected contention'),
      async () => {
        assert.equal((await post('/release', release)).status, 409)
        assert.equal((await post('/load', { id: 'gguf', allowMultiple: true })).status, 409)
      },
    )
  } finally {
    secondOwner.stop()
  }
  assert.equal(commands.length, 0)
  assert.match((await (await post('/release', release)).json()).error, /изменился/)
  assert.equal((await post('/send', { question: 'test', model: 'ollama:other' })).status, 412)
  assert.equal((await post('/load', { id: 'gguf', allowMultiple: true })).status, 412)
  assert.deepEqual(
    commands.map((c) => [c.type, c.purpose]),
    [
      ['release', undefined],
      ['admit', 'use'],
      ['admit', 'load'],
    ],
  )
})
