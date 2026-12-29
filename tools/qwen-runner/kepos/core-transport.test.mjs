import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createCoreHost, createCoreTransport, CoreTransportError } from './core-transport.mjs'

const ping = { type: 'ping' }
const pong = { type: 'pong' }
const features = [
  'edit',
  'generate',
  'lineage',
  'shape',
  'reserve',
  'recall',
  'admit',
  'plan',
  'workflow',
  'review_workflow',
  'intent',
  'parse_instruction',
  'adaptive_context',
  'skills',
  'reader_packs',
  'edit_review',
  'agent_prompts',
  'edit_memory',
  'edit_checklist',
  'chat_plan',
  'batch',
  'compare_screen',
  'compare_output',
  'recover',
  'queue_control',
  'schedule',
  'resolve',
  'observe',
  'inference',
  'provider_stream',
  'reflect',
  'partition',
]
const capabilities = { type: 'capabilities', features }
const frame = (event = pong, seq = 1) => JSON.stringify({ v: 1, seq, event }) + '\n'
const limit = 256 * 1024

// A local peer can deliver arbitrary chunks, including a partial UTF-8 character.
function mockChild(onRequest, close = (child) => child.emit('close', 0)) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stdin = new PassThrough()
  child.kill = (signal) => {
    child.killed = signal
    child.stdin.destroy()
    child.stdout.destroy()
  }
  const lines = []
  child.stdin.on('data', (chunk) => {
    lines.push(chunk.toString())
    onRequest(child, chunk)
  })
  child.stdin.on('end', () => close(child))
  return { child, lines }
}

function fixture(onRequest, { close, timeout = 1000, startup } = {}) {
  const { child, lines } = mockChild(onRequest, close)
  const core = createCoreTransport(() => child, timeout, startup)
  return { ...core, child, lines }
}

test('one isolated stdio process per callback, ordered requests and clean EOF', async () => {
  let command
  const core = createCoreTransport((path, args, options) => {
    command = { path, args, options }
    return spawn(
      process.execPath,
      [
        '-e',
        `
      const input = require('node:readline').createInterface({ input: process.stdin })
      input.on('line', line => process.stdout.write(line + '\\n'))
    `,
      ],
      options,
    )
  })
  assert.equal(command, undefined)
  const result = await core.withCore(undefined, async (request) => {
    assert.deepEqual(await request(ping), ping)
    return request({ type: 'edit', text: 'абв\n🌱' })
  })
  assert.deepEqual(result, { type: 'edit', text: 'абв\n🌱' })
  const path = fileURLToPath(new URL('../../kepos-core/target/release/kepos-core', import.meta.url))
  assert.equal(command.path, process.platform === 'win32' ? path + '.exe' : path)
  assert.deepEqual(command.args, ['stdio'])
  assert.deepEqual(command.options.env, {})
  assert.equal(command.options.shell, false)
  assert.deepEqual(command.options.stdio, ['pipe', 'pipe', 'ignore'])
})

test('sequence starts at one, split multibyte output and exact limit are accepted', async () => {
  const event = { type: 'chunk', text: '🌱' }
  event.text += 'x'.repeat(limit - Buffer.byteLength(frame(event)) + 1)
  let seq = 0
  const { withCore, lines } = fixture(({ stdout }) => {
    const bytes = Buffer.from(frame(event, ++seq))
    const cut = bytes.indexOf('🌱') + 1
    stdout.write(bytes.subarray(0, cut))
    stdout.write(bytes.subarray(cut, -1))
    stdout.write(bytes.subarray(-1))
  })
  await withCore(undefined, async (request) => {
    assert.deepEqual(await request(event), event)
    assert.deepEqual(await request(ping), event)
  })
  assert.deepEqual(lines, [frame(event), frame(ping, 2)])
})

test('probe requires the commands used by this host and hides diagnostics', async () => {
  const good = fixture(({ stdout }) =>
    stdout.write(frame({ ...capabilities, features: [...features, 'next'] })),
  )
  await good.checkCore()
  assert.deepEqual(good.lines, [frame({ type: 'describe' })])
  for (const data of [
    frame(),
    frame({ ...capabilities, features: ['edit', 'generate'] }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'review_workflow') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'intent') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'parse_instruction') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'adaptive_context') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'queue_control') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'reader_packs') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'edit_review') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'agent_prompts') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'edit_memory') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'edit_checklist') }),
    frame({ ...capabilities, features: features.filter((feature) => feature !== 'chat_plan') }),
    frame({ ...capabilities, features: [...features, 42] }),
    frame({ ...capabilities, text: 'private' }),
    frame({ type: 'pong', text: 'private' }),
    frame(ping),
    frame(pong, 2),
    frame({}),
    frame(null),
    frame({ type: 42 }),
    frame({ type: ' ' }),
    frame().replace('"v":1', '"v":2'),
    frame().replace('"v":1', '"v":1,"private":true'),
    'private\n',
    '\n',
    frame() + frame(),
    frame() + 'partial',
  ]) {
    const core = fixture(({ stdout }) => stdout.write(data))
    await assert.rejects(
      core.checkCore(),
      (error) => error instanceof CoreTransportError && !error.message.includes('private'),
    )
  }
})

test('invalid UTF-8 is rejected instead of silently changing a file', async () => {
  const bytes = Buffer.from(frame({ type: 'edit', text: 'X' }))
  bytes[bytes.indexOf('X')] = 255
  const core = fixture(({ stdout }) => stdout.write(bytes))
  await assert.rejects(
    core.withCore(undefined, (request) => request(ping)),
    CoreTransportError,
  )
})

test('a trailing reply, nonzero exit or broken pipe invalidates the run', async () => {
  for (const close of [
    ({ stdout }) => stdout.write(frame()),
    (child) => child.emit('close', 2),
    (child) => child.emit('error', Error('private')),
    ({ stdin }) => stdin.emit('error', Error('private')),
    ({ stdout }) => stdout.emit('error', Error('private')),
  ]) {
    const core = fixture(({ stdout }) => stdout.write(frame(capabilities)), { close })
    await assert.rejects(core.checkCore(), CoreTransportError)
  }
  const unavailable = createCoreTransport(() => {
    throw Error('private')
  })
  await assert.rejects(unavailable.checkCore(), CoreTransportError)
})

test('round trip limits count bytes and reject oversized unterminated input', async () => {
  const outgoing = fixture(() => assert.fail('unexpected write'))
  await assert.rejects(
    outgoing.withCore(undefined, (request) => request({ type: 'big', text: 'я'.repeat(limit / 2) })),
    CoreTransportError,
  )
  assert.deepEqual(outgoing.lines, [])
  const incoming = fixture(({ stdout }) => {
    stdout.write(Buffer.alloc(limit))
    stdout.write('x')
  })
  await assert.rejects(incoming.checkCore(), CoreTransportError)
  assert.equal(incoming.child.killed, 'SIGKILL')
})

test('parallel requests fail closed and the callback cannot conceal a protocol error', async () => {
  const core = fixture(() => {})
  await assert.rejects(
    core.withCore(undefined, async (request) => {
      const results = await Promise.allSettled([request(ping), request(ping)])
      for (const result of results) assert.ok(result.reason instanceof CoreTransportError)
    }),
    CoreTransportError,
  )
  assert.deepEqual(core.lines, [frame(ping)])
  assert.equal(core.child.killed, 'SIGKILL')
})

test('aborts, missing response and unresponsive shutdown stop the child', async () => {
  let launched = false
  const never = createCoreTransport(() => {
    launched = true
  })
  await assert.rejects(
    never.withCore(AbortSignal.abort(), () => {}),
    CoreTransportError,
  )
  assert.equal(launched, false)
  const controller = new AbortController()
  const cancelled = fixture(() => controller.abort())
  await assert.rejects(
    cancelled.withCore(controller.signal, (request) => request(ping)),
    CoreTransportError,
  )
  assert.equal(cancelled.child.killed, 'SIGKILL')
  for (const respond of [true, false]) {
    const hung = fixture(({ stdout }) => respond && stdout.write(frame(capabilities)), {
      close() {},
      timeout: 15,
    })
    await assert.rejects(hung.checkCore(), CoreTransportError)
    assert.equal(hung.child.killed, 'SIGKILL')
  }
})

test('only the first response has a longer startup allowance', async () => {
  let first = true
  const core = fixture(
    ({ stdout }) => {
      if (first) setTimeout(() => stdout.write(frame()), 40)
      first = false
    },
    { timeout: 10, startup: 2000 },
  )
  await assert.rejects(
    core.withCore(undefined, async (request) => {
      assert.deepEqual(await request(ping), pong)
      await request(ping)
    }),
    CoreTransportError,
  )
  assert.deepEqual(core.lines, [frame(ping), frame(ping, 2)])
  assert.equal(core.child.killed, 'SIGKILL')
})

test('host errors survive cleanup and are never retried by the transport', async () => {
  const core = fixture(({ stdout }) => stdout.write(frame()))
  const failure = Error('external host failure')
  await assert.rejects(
    core.withCore(undefined, async (request) => {
      await request(ping)
      throw failure
    }),
    (error) => error === failure,
  )
  assert.equal(core.child.killed, 'SIGKILL')
  assert.deepEqual(core.lines, [frame(ping)])
})

const sessionCapabilities = { ...capabilities, features: [...features, 'sessions'] }
const line = (reply) => JSON.stringify(reply) + '\n'
function hostFixture(t, respond, hello = sessionCapabilities) {
  const { child, lines } = mockChild(({ stdout }, chunk) => {
    const { v, seq, channel, op, event } = JSON.parse(chunk)
    const reply = { v, seq, channel }
    if (op === 'close' || op === 'cancel') reply.op = op === 'close' ? 'closed' : 'cancelled'
    else Object.assign(reply, { op: 'result', event: event.type === 'describe' ? hello : pong })
    if (channel === 1) stdout.write(line(reply))
    else respond(stdout, reply, event)
  })
  const host = createCoreHost(() => child, 100, 1000)
  t.after(host.stop)
  return { ...host, child, lines }
}

test('v2 requires sessions before admitting any user work', async (t) => {
  const host = hostFixture(t, () => {}, capabilities)
  let started = false
  await assert.rejects(
    host.withCore(undefined, () => {
      started = true
    }),
    CoreTransportError,
  )
  assert.equal(started, false)
  assert.equal(host.child.killed, 'SIGKILL')
})

for (const [name, corrupt] of [
  ['wrong channel', (out, reply) => out.write(line({ ...reply, channel: 1 }))],
  ['wrong sequence', (out, reply) => out.write(line({ ...reply, seq: reply.seq + 1 }))],
  ['wrong operation', (out, reply) => out.write(line({ ...reply, op: 'closed', event: undefined }))],
  [
    'invalid UTF-8',
    (out, reply) => {
      const bytes = Buffer.from(line({ ...reply, event: { ...pong, text: 'X' } }))
      bytes[bytes.indexOf('X')] = 255
      out.write(bytes)
    },
  ],
  [
    'oversized reply',
    (out, reply) => {
      const bytes = Buffer.from(line({ ...reply, event: { ...pong, text: 'я'.repeat(limit / 2) } }))
      out.write(bytes.subarray(0, limit))
      out.write(bytes.subarray(limit))
    },
  ],
  [
    'missing close acknowledgement',
    (out, reply) => (reply.op === 'closed' ? out.end() : out.write(line(reply))),
  ],
  ['timeout', () => {}],
]) {
  test('v2 poisons the connection before publishing on ' + name, async (t) => {
    const host = hostFixture(t, corrupt)
    await host.checkCore()
    await assert.rejects(
      host.withCore(undefined, (send) => send(ping)),
      CoreTransportError,
    )
    assert.equal(host.child.killed, 'SIGKILL')
  })
}

test('v2 separates coalesced replies with a partial UTF-8 character in the second', async (t) => {
  let first
  const host = hostFixture(t, (out, reply, event) => {
    if (reply.op === 'closed') return out.write(line(reply))
    const data = line({ ...reply, event: { ...pong, text: '🌱' + event.id } })
    if (!first) {
      first = data
      return
    }
    const bytes = Buffer.from(first + data)
    const cut = bytes.lastIndexOf('🌱') + 1
    out.write(bytes.subarray(0, cut))
    out.write(bytes.subarray(cut))
  })
  const call = (id) => host.withCore(undefined, (send) => send({ ...ping, id }))
  assert.deepEqual(await Promise.all([call(1), call(2)]), [
    { ...pong, text: '🌱1' },
    { ...pong, text: '🌱2' },
  ])
})

test('v2 parallel requests poison their channel even when the callback catches both', async (t) => {
  const host = hostFixture(t, (out, reply) => out.write(line(reply)))
  await assert.rejects(
    host.withCore(undefined, async (send) => {
      const results = await Promise.allSettled([send(ping), send(ping)])
      for (const result of results) assert.ok(result.reason instanceof CoreTransportError)
    }),
    CoreTransportError,
  )
  assert.equal(JSON.parse(host.lines.at(-1)).op, 'cancel')
  assert.deepEqual(await host.withCore(undefined, (send) => send(ping)), pong)
})
