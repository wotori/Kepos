// One owner, one private stdio v2 connection. Channels are short-lived and
// independent. The transport never resends work, including after child exit.
import { spawn } from 'node:child_process'
import { CoreTransportError, isEvent, maxBytes, launchCore, verifyFeatures } from './core-wire.mjs'

const maxChannels = 32
const expected = { open: 'result', call: 'result', close: 'closed', cancel: 'cancelled' }

function connection(launch, timeoutMs, startupMs, replyLimit) {
  const child = launchCore(launch, 'serve')
  const lifetime = new AbortController()
  const pending = []
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let seq = 0
  let bytes = 0
  let parts = []

  function fail() {
    if (lifetime.signal.aborted) return
    const error = new CoreTransportError()
    lifetime.abort(error)
    for (const item of pending.splice(0)) {
      clearTimeout(item.timer)
      item.reject(error)
    }
    parts = []
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
  }

  // Rust processes frames in FIFO order. Reject a response for a different
  // channel, even if it is another currently active one. Bound every line,
  // including when several responses arrive in one OS read.
  function receive(chunk) {
    if (lifetime.signal.aborted) return
    let pos = 0
    while (pos < chunk.length) {
      const current = pending[0]
      if (!current) return fail()
      const end = chunk.indexOf(10, pos)
      const part = chunk.subarray(pos, end < 0 ? chunk.length : end)
      bytes += part.length
      if (bytes > replyLimit) return fail()
      parts.push(part)
      if (end < 0) return
      pos = end + 1
      let reply
      try {
        reply = JSON.parse(decoder.decode(Buffer.concat(parts, bytes)))
      } catch {
        return fail()
      }
      parts = []
      bytes = 0
      if (
        reply?.v !== 2 ||
        reply.seq !== current.seq ||
        reply.channel !== current.channel ||
        (reply.op !== current.expect && reply.op !== 'rejected') ||
        Object.keys(reply).length !== (reply.op === 'result' ? 5 : 4) ||
        (reply.op === 'result' && !isEvent(reply.event))
      )
        return fail()
      clearTimeout(current.timer)
      pending.shift()
      current.resolve(reply)
    }
  }

  child.on('error', fail)
  child.once('exit', fail)
  child.once('close', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  child.stdout.once('end', fail)
  child.stdout.on('data', receive)

  // Each channel can have one request in flight and one cancellation queued
  // behind it. The sequence of the opening frame is a non-reusable channel ID.
  function send(op, channel, event) {
    if (lifetime.signal.aborted) throw new CoreTransportError()
    if (seq >= 0xffffffff || pending.length >= maxChannels * 2) {
      fail()
      throw new CoreTransportError()
    }
    const next = seq + 1
    channel ??= next
    let line
    try {
      line = JSON.stringify({ v: 2, seq: next, channel, op, event })
    } catch {
      throw new CoreTransportError()
    }
    if (Buffer.byteLength(line) > maxBytes) throw new CoreTransportError()
    seq = next
    const { promise, resolve, reject } = Promise.withResolvers()
    const timer = setTimeout(fail, seq === 1 ? startupMs : timeoutMs)
    pending.push({ channel, seq, expect: expected[op], resolve, reject, timer })
    try {
      child.stdin.write(line + '\n')
    } catch {
      fail()
    }
    return { channel, promise }
  }
  return { send, fail, signal: lifetime.signal }
}

// Abort even when a callback is waiting for model I/O rather than a frame.
// The callback also receives the combined signal to release its own resources.
async function untilAborted(signal, use) {
  if (signal.aborted) throw new CoreTransportError()
  const { promise, reject } = Promise.withResolvers()
  const abort = () => reject(new CoreTransportError())
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([
      promise,
      Promise.resolve().then(() => {
        if (signal.aborted) throw new CoreTransportError()
        return use()
      }),
    ])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

async function session(peer, owner, use) {
  const scope = new AbortController()
  const signal = AbortSignal.any(owner ? [owner, peer.signal, scope.signal] : [peer.signal, scope.signal])
  let channel,
    busy = false,
    invalid = false,
    closed = false
  async function exchange(event) {
    if (closed || busy || invalid || signal.aborted || !isEvent(event)) {
      invalid = true
      throw new CoreTransportError()
    }
    busy = true
    try {
      const sent = peer.send(channel ? 'call' : 'open', channel, event)
      channel = sent.channel
      const reply = await sent.promise
      if (reply.op === 'rejected') channel = undefined
      if (!channel || closed || invalid || signal.aborted) throw new CoreTransportError()
      return reply.event
    } catch (error) {
      invalid = true
      throw error
    } finally {
      busy = false
    }
  }

  function request(event) {
    const result = exchange(event)
    // An abandoned request must not outlive a failed callback as an unhandled
    // rejection. It still poisons the channel and cannot produce a result.
    result.catch(() => {})
    return result
  }

  try {
    const result = await untilAborted(signal, () => use(request, signal))
    if (busy || invalid || signal.aborted) throw new CoreTransportError()
    closed = true
    if (channel) {
      const ack = await peer.send('close', channel).promise
      if (ack.op !== 'closed' || signal.aborted) throw new CoreTransportError()
    }
    return result
  } finally {
    scope.abort()
    if (!closed && channel && !peer.signal.aborted) {
      closed = true
      // An interrupted open may itself have been rejected. Discard its
      // cancellation response without obscuring the original callback error.
      try {
        await peer.send('cancel', channel).promise
      } catch {
        peer.fail()
      }
    }
    closed = true
  }
}

export function createCoreHost(launch = spawn, timeoutMs = 5000, startupMs = 15000) {
  return createChannelHost(launch, (reply) => verifyFeatures(reply, true), maxBytes, timeoutMs, startupMs)
}

// Both private processes share the transport and cancellation semantics.
// The storage worker has a different handshake and larger read-only replies.
export function createChannelHost(launch, verify, replyLimit, timeoutMs = 5000, startupMs = 15000) {
  let peer,
    ready,
    stopped = false,
    active = 0
  function start() {
    if (stopped) throw new CoreTransportError()
    if (!peer || peer.signal.aborted) {
      const current = (peer = connection(launch, timeoutMs, startupMs, replyLimit))
      ready = session(current, undefined, (send) => send({ type: 'describe' }))
        .then(verify)
        .catch(() => {
          current.fail()
          throw new CoreTransportError()
        })
      // The first caller may cancel before its first microtask.
      ready.catch(() => {})
    }
    return { current: peer, ready }
  }
  async function checkCore() {
    const { current, ready } = start()
    await ready
    if (current.signal.aborted) throw new CoreTransportError()
  }
  async function withCore(signal, use) {
    if (signal?.aborted || active >= maxChannels) throw new CoreTransportError()
    const { current, ready } = start()
    active++
    try {
      if (signal) await untilAborted(signal, () => ready)
      else await ready
      return await session(current, signal, use)
    } finally {
      active--
    }
  }
  function stop() {
    stopped = true
    peer?.fail()
  }
  return { checkCore, withCore, stop }
}
