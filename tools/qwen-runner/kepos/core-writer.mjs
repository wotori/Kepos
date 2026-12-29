// A file publication is a synchronous callback inside finish(). Keep that
// boundary: Rust holds BEGIN IMMEDIATE while the owner checks the latest
// branch and publishes, then commits the row delta and receipt together.
// One private I/O worker keeps stdio moving while the callback waits.
import { Worker } from 'node:worker_threads'
import { accessSync, constants } from 'node:fs'
import { CoreTransportError } from './core-wire.mjs'

const maxBytes = 64 * 1024 * 1024
export function checkWriterBinary() {
  accessSync(new URL('../../kepos-core/target/release/kepos-writer', import.meta.url), constants.X_OK)
}

function connect(dir, { dev, ino }) {
  // The only shared fields are acknowledgement, affected rows and exit flag.
  const state = new Int32Array(new SharedArrayBuffer(12))
  const worker = new Worker(new URL('./writer-worker.mjs', import.meta.url), {
    workerData: { dir, dev, ino, state },
    execArgv: [],
    env: {},
  })
  let seq = 0,
    closed = false
  function stop() {
    if (closed) return
    closed = true
    Atomics.store(state, 2, 1)
    worker.postMessage(null)
  }
  worker.once('error', stop)
  worker.unref()
  function fail(uncertain = false) {
    stop()
    throw Object.assign(new CoreTransportError(), { code: uncertain ? 'outcome_unknown' : 'storage' })
  }
  function call(command, expected) {
    if (closed || seq >= 0xffffffff || Atomics.load(state, 2)) fail()
    // Raw document rows are already JSON strings. Only the envelope (for
    // example, a project name) must be representable as a Rust string.
    const line = JSON.stringify({ v: 1, seq: seq + 1, command }, (_key, value) => {
      if (typeof value === 'string' && !value.isWellFormed()) throw Error('invalid text')
      return value
    })
    if (Buffer.byteLength(line) > maxBytes) throw Error('context')
    Atomics.store(state, 0, 0)
    if (Atomics.load(state, 2)) fail()
    const writes = command.type === 'commit' || command.type === 'job'
    worker.postMessage({ line, seq: ++seq, expected })
    Atomics.wait(state, 0, 0, 15000)
    const outcome = Atomics.load(state, 0)
    if (outcome === 2) throw Object.assign(new CoreTransportError(), { code: 'storage' })
    if (outcome !== 1) fail(writes)
    return Atomics.load(state, 1)
  }
  try {
    if (call({ type: 'describe' }, 'ready') !== 1) fail()
  } catch (error) {
    stop()
    throw error
  }
  return { call, stop, alive: () => !closed && !Atomics.load(state, 2) }
}

export function createHistoryWriter(dir, identity, checkIdentity) {
  let connection = connect(dir, identity)
  let active,
    stopped = false
  function start() {
    if (stopped) throw new CoreTransportError()
    checkIdentity()
    // Only a new, independent operation can start another writer. Never
    // replay a lost COMMIT or continue an old transaction in a new worker.
    if (!connection.alive()) {
      connection.stop()
      connection = connect(dir, identity)
    }
    return connection
  }
  function stop() {
    stopped = true
    connection.stop()
  }
  function transaction(read, fn) {
    if (active) throw Error('nested transaction')
    const { call, stop: discard } = start()
    call({ type: 'begin' }, 'locked')
    const batch = { type: 'commit' }
    active = batch
    let committing = false
    try {
      // Release the host's read snapshot before Rust needs an exclusive
      // lock for COMMIT. No other writer can enter in between.
      const result = read(() => {
        const value = fn()
        if (typeof value?.then === 'function') throw Error('async transaction')
        return value
      })
      checkIdentity()
      committing = true
      call(batch, 'committed')
      return result
    } catch (error) {
      // A refused COMMIT already consumed the transaction. Local serialization
      // and validation failures still need an explicit rollback.
      if (!committing || !(error instanceof CoreTransportError)) {
        try {
          call({ type: 'rollback' }, 'rolled_back')
        } catch {
          discard()
        }
      }
      throw error
    } finally {
      active = undefined
    }
  }
  function change(mutation) {
    if (!active || active.change) throw Error('unexpected history write')
    active.change = mutation
  }
  function receipt(job) {
    if (!active || active.receipt) throw Error('unexpected receipt')
    active.receipt = job
  }
  function job(job) {
    if (active) throw Error('nested job')
    return start().call({ type: 'job', job }, 'changed')
  }
  return { transaction, change, receipt, job, stop }
}
