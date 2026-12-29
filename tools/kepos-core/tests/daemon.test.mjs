// Real release binary. The launch wrapper only observes process and protocol
// boundaries, and lets a test simulate an unexpected child exit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  bindCore,
  createCoreHost,
  CoreTransportError,
  withCore,
} from '../../qwen-runner/kepos/core-transport.mjs'

const ping = (request) => request({ type: 'ping' })
const pong = { type: 'pong' }
const start = (source) => ({ type: 'start', source, at: 1, max_repairs: 0 })
const read = { type: 'read_range', revision: 0, start: 1, end: 1 }
const inference = {
  type: 'inference',
  settings: {
    provider: 'ollama',
    capacity: 4096,
    limit: 512,
    structured: false,
    preview: false,
    supported: true,
    threads: null,
  },
}

function transportError(error) {
  assert.ok(error instanceof CoreTransportError)
  assert.equal(error.name, 'CoreTransportError')
  assert.doesNotMatch(error.message + JSON.stringify(error), /private-/)
  return true
}

function fixture(t) {
  const launches = []
  const host = createCoreHost((path, args, options) => {
    const child = spawn(path, args, options)
    const closed = new Promise((resolve) => child.once('close', resolve))
    const entry = { child, path, args, options, closed, probes: [] }
    launches.push(entry)
    const write = child.stdin.write
    child.stdin.write = function (chunk, ...rest) {
      if (chunk.toString().includes('"describe"')) entry.probes.push(JSON.parse(chunk).v)
      return write.call(this, chunk, ...rest)
    }
    return child
  })
  t.after(() => host.stop())
  return { host, launches }
}

test('a late callback cannot attach to a new process after the original request failed', async (t) => {
  const { host, launches } = fixture(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const settled = Promise.withResolvers()
  const active = bindCore(host, () =>
    withCore(t.signal, async (request) => {
      await ping(request)
      entered.resolve()
      await release.promise
      settled.resolve(withCore(undefined, ping))
    }),
  )()
  await Promise.race([active, entered.promise])
  launches[0].child.kill('SIGKILL')
  await assert.rejects(active, transportError)
  await launches[0].closed
  release.resolve()
  await assert.rejects(settled.promise, transportError)
  assert.equal(launches.length, 1)
  assert.deepEqual(await bindCore(host, () => withCore(t.signal, ping))(), pong)
  assert.equal(launches.length, 2)
})

test('32 channels can run concurrently without admitting another or sharing drafts', async (t) => {
  const { host, launches } = fixture(t)
  const release = Promise.withResolvers()
  const entered = Array.from({ length: 32 }, () => Promise.withResolvers())
  const all = Promise.all(
    entered.map((step, i) =>
      host.withCore(t.signal, async (send) => {
        await send(start('unique-' + i))
        step.resolve()
        await release.promise
        assert.equal((await send(read)).window.text, 'unique-' + i)
      }),
    ),
  )
  await Promise.race([all, Promise.all(entered.map((p) => p.promise))])
  await assert.rejects(host.withCore(t.signal, ping), transportError)
  release.resolve()
  await all
  assert.deepEqual(await host.withCore(t.signal, ping), pong)
  assert.equal(launches.length, 1)
})

// Keep a callback suspended between two host operations. Killing a session
// must reject its owner without waiting for this callback to return.
async function hold(t, host, signal) {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const done = host.withCore(signal, async (request) => {
    await request(start('private-draft'))
    entered.resolve(request)
    await release.promise
  })
  const request = await Promise.race([entered.promise, done])
  return { done, request }
}

test('one lazy private process and one preflight across concurrent callers and repeated sessions', async (t) => {
  const { host, launches } = fixture(t)
  await assert.rejects(host.withCore(AbortSignal.abort(), ping), transportError)
  assert.equal(launches.length, 0)
  const [reply] = await Promise.all([host.withCore(undefined, ping), host.checkCore(), host.checkCore()])
  assert.deepEqual(reply, pong)
  for (let i = 0; i < 110; i++) {
    const source = 'draft-' + i
    const response = await host.withCore(undefined, (request) => request(start(source)))
    assert.equal(response.window.text, source)
  }
  await host.checkCore()
  assert.equal(launches.length, 1)
  const [{ path, args, options, probes }] = launches
  const bin = fileURLToPath(new URL('../target/release/kepos-core', import.meta.url))
  assert.equal(path, process.platform === 'win32' ? bin + '.exe' : bin)
  assert.deepEqual(args, ['serve'])
  assert.equal(options.shell, false)
  assert.deepEqual(options.env, {})
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore'])
  assert.deepEqual(probes, [2])
})

test(
  'nested provider streams keep independent unfinished lines while an edit advances',
  { timeout: 20000 },
  async (t) => {
    const { host, launches } = fixture(t)
    async function buffer(request, content) {
      assert.equal((await request(inference)).type, 'inference_ready')
      const chunk = JSON.stringify({ message: { content }, done: true })
      const partial = await request({ type: 'provider_data', chunk })
      assert.deepEqual(partial, { type: 'provider_events', events: [], outcome: null })
    }
    const result = await host.withCore(undefined, async (edit) => {
      await edit(start('private-draft'))
      await host.withCore(undefined, async (first) => {
        await buffer(first, 'Север')
        await host.withCore(undefined, async (second) => {
          await buffer(second, 'Юг 🌱')
          const [b, draft, a] = await Promise.all([
            second({ type: 'provider_end' }),
            edit({ type: 'replace_exact', revision: 0, old: 'draft', new: 'revision', more: false }),
            first({ type: 'provider_end' }),
          ])
          assert.deepEqual(a.events, [{ kind: 'text', text: 'Север' }])
          assert.deepEqual(b.events, [{ kind: 'text', text: 'Юг 🌱' }])
          assert.deepEqual(draft, { type: 'verify', revision: 1, source: 'private-revision' })
        })
      })
      return edit({ type: 'checked', revision: 1, passed: true, at: 0 })
    })
    assert.deepEqual(result, { type: 'complete', revision: 1 })
    assert.equal(launches.length, 1)
  },
)

test(
  'unknown events, callback errors and cancellation affect only their own session',
  { timeout: 20000 },
  async (t) => {
    const { host, launches } = fixture(t)
    await host.withCore(undefined, async (sibling) => {
      await sibling(start('survivor'))
      await assert.rejects(
        host.withCore(undefined, (request) => request({ type: 'private-unknown' })),
        transportError,
      )
      const failure = Error('host callback')
      await assert.rejects(
        host.withCore(undefined, async (request) => {
          await ping(request)
          throw failure
        }),
        (error) => error === failure,
      )
      const controller = new AbortController()
      const held = await hold(t, host, controller.signal)
      controller.abort(Error('private-cancel'))
      await assert.rejects(held.done, transportError)
      await assert.rejects(held.request(read), transportError)
      assert.equal((await sibling(read)).window.text, 'survivor')
    })
    assert.deepEqual(await host.withCore(undefined, ping), pong)
    assert.equal(launches.length, 1)
  },
)

test(
  'child death fails all active sessions without replay and only a new call starts a replacement',
  { timeout: 20000 },
  async (t) => {
    const { host, launches } = fixture(t)
    const held = await Promise.all([hold(t, host), hold(t, host)])
    assert.equal(launches.length, 1)
    launches[0].child.kill('SIGKILL')
    await Promise.all(held.map(({ done }) => assert.rejects(done, transportError)))
    await launches[0].closed
    assert.equal(launches.length, 1)
    assert.deepEqual(await host.withCore(undefined, ping), pong)
    await assert.rejects(held[0].request(read), transportError)
    assert.deepEqual(
      launches.map((entry) => entry.probes),
      [[2], [2]],
    )
  },
)

test(
  'stop closes the process permanently, including sessions suspended in callbacks',
  { timeout: 20000 },
  async (t) => {
    const { host, launches } = fixture(t)
    const held = await hold(t, host)
    host.stop()
    host.stop()
    await assert.rejects(held.done, transportError)
    await launches[0].closed
    await assert.rejects(host.withCore(undefined, ping), transportError)
    await assert.rejects(host.checkCore(), transportError)
    assert.equal(launches.length, 1)
  },
)
