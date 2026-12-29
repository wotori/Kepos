// Keep the isolated v1 transport for explicit single-use calls and embedding.
// Owner requests bind a private v2 host for the lifetime of the local app.
import { spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { CoreTransportError, isEvent, maxBytes, launchCore, verifyFeatures } from './core-wire.mjs'
export { CoreTransportError } from './core-wire.mjs'
export { createCoreHost } from './core-host.mjs'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
// The injection seam is for local fixtures.
export function createCoreTransport(launch = spawn, timeoutMs = 5000, startupMs = timeoutMs) {
  async function withCore(signal, use) {
    if (signal?.aborted) throw new CoreTransportError()
    const child = launchCore(launch, 'stdio')
    const done = Promise.withResolvers()
    let seq = 0,
      pending,
      timer,
      failure,
      closing = false,
      closed = false
    function fail() {
      if (failure) return failure
      failure = new CoreTransportError()
      clearTimeout(timer)
      pending?.reject(failure)
      pending = undefined
      if (!closed) child.kill('SIGKILL')
      done.resolve()
      return failure
    }
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.once('close', (code) => {
      closed = true
      if (!closing || code !== 0) fail()
      else done.resolve()
    })
    child.stdout.on('data', (chunk) => {
      if (!pending) return fail()
      const end = chunk.indexOf(10)
      if (end !== -1 && end !== chunk.length - 1) return fail()
      const part = end === -1 ? chunk : chunk.subarray(0, end)
      pending.size += part.length
      if (pending.size > maxBytes) return fail()
      pending.chunks.push(part)
      if (end === -1) return
      try {
        const reply = JSON.parse(decoder.decode(Buffer.concat(pending.chunks)))
        if (reply?.v !== 1 || reply.seq !== seq || Object.keys(reply).length !== 3 || !isEvent(reply.event))
          return fail()
        clearTimeout(timer)
        pending.resolve(reply.event)
        pending = undefined
      } catch {
        fail()
      }
    })
    signal?.addEventListener('abort', fail, { once: true })

    async function request(event) {
      if (failure || closing || pending || !isEvent(event)) throw fail()
      let line
      try {
        line = JSON.stringify({ v: 1, seq: ++seq, event })
      } catch {
        throw fail()
      }
      if (Buffer.byteLength(line) > maxBytes) throw fail()
      const reply = Promise.withResolvers()
      pending = { ...reply, chunks: [], size: 0 }
      timer = setTimeout(fail, seq === 1 ? startupMs : timeoutMs)
      try {
        child.stdin.write(line + '\n')
      } catch {
        fail()
      }
      return reply.promise
    }

    try {
      if (signal?.aborted) throw fail()
      const result = await use(request)
      if (failure || pending) throw fail()
      // Wait for EOF and a clean exit before allowing the host to publish.
      // A late extra line is still a protocol error, even after the last reply.
      closing = true
      timer = setTimeout(fail, timeoutMs)
      try {
        child.stdin.end()
      } catch {
        throw fail()
      }
      await done.promise
      if (failure) throw failure
      return result
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', fail)
      if (!closed) fail()
    }
  }

  async function checkCore() {
    const reply = await withCore(undefined, (request) => request({ type: 'describe' }))
    verifyFeatures(reply)
  }
  return { withCore, checkCore }
}

// A freshly built executable can take longer to start under concurrent
// load. Keep the per-message and clean-exit deadlines short. Owner abort
// and the total task deadline remain in force during startup.
const isolated = createCoreTransport(spawn, 5000, 15000)
export const checkCore = isolated.checkCore
const owners = new AsyncLocalStorage()

export function ownerEditReview() {
  return owners.getStore()?.host.editReview
}

// Only an owner may configure its editor, and only on a fresh edit channel.
export function editorCatalog(request) {
  const manifest = owners.getStore()?.host.editorPack
  return request(manifest === undefined ? { type: 'skills' } : { type: 'configure_skills', manifest })
}

// Each owner supplies its own process. Even a nested inference inside an
// edit gets a fresh channel. Never use enterWith or a global singleton.
export function bindCore(host, fn) {
  return host ? (...args) => owners.run({ host }, fn, ...args) : fn
}

export function withCore(signal, use) {
  const scope = owners.getStore()
  if (!scope) return isolated.withCore(signal, use)
  const { host, lifetime } = scope
  // An old callback may still be unwinding after the child exited. It
  // cannot open nested work against a replacement process.
  const parent = lifetime && signal ? AbortSignal.any([lifetime, signal]) : (lifetime ?? signal)
  return host.withCore(parent, (request, channel) =>
    owners.run({ host, lifetime: channel }, use, request, channel),
  )
}
