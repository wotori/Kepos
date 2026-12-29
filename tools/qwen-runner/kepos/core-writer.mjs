// A file publication is a synchronous callback inside finish(). Keep that
// boundary: Rust holds BEGIN IMMEDIATE while checking the latest branch
// and the owner publishes, then commits the new turn and receipt together.
// One private I/O worker keeps stdio moving while the callback waits.
import { Worker } from 'node:worker_threads'
import { accessSync, constants } from 'node:fs'
import { CoreTransportError } from './core-wire.mjs'

const maxBytes = 64 * 1024 * 1024
export function checkWriterBinary() {
  accessSync(new URL('../../kepos-core/target/release/kepos-writer', import.meta.url), constants.X_OK)
}

function connect(dir, { dev, ino }, bootstrap = false) {
  // Acknowledgement, numeric value, exit flag and allowlisted response index.
  const state = new Int32Array(new SharedArrayBuffer(16))
  const worker = new Worker(new URL('./writer-worker.mjs', import.meta.url), {
    workerData: { dir, dev, ino, state, bootstrap },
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
    const writes = command.type === 'commit' || command.type === 'job' || command.type === 'finish'
    worker.postMessage({ line, seq: ++seq, expected })
    Atomics.wait(state, 0, 0, 15000)
    const outcome = Atomics.load(state, 0)
    if (outcome === 2) {
      const stale =
        ['reflect', 'auto_title'].includes(command.change?.edit?.type) && Atomics.load(state, 1) === 1
      throw Object.assign(new CoreTransportError(), { code: stale ? 'stale' : 'storage' })
    }
    if (outcome !== 1) fail(writes)
    if (Array.isArray(expected)) {
      const action = expected[Atomics.load(state, 3)]
      const value = Atomics.load(state, 1)
      if (!action || (value && (!['enqueue', 'hold'].includes(action) || value > command.input.rows.length)))
        fail()
      return { action, previous: value ? value - 1 : null }
    }
    return Atomics.load(state, 1)
  }
  try {
    if (!bootstrap && call({ type: 'describe' }, 'ready') !== 1) fail()
  } catch (error) {
    stop()
    throw error
  }
  return { call, stop, alive: () => !closed && !Atomics.load(state, 2) }
}

// A bootstrap process holds a single transaction. It can only import a new
// profile or backfill missing projections. Its lifetime ends before serve.
export function initializeHistory(dir, identity, checkIdentity, missing, populate) {
  checkIdentity()
  const { call, stop } = connect(dir, identity, true)
  let pending = false
  try {
    const profile = call({ type: 'inspect' }, 'profile')
    if (profile === 2) throw Error(missing)
    if (profile !== 0 && profile !== 1) throw Error('Неизвестная версия базы Kepos')
    pending = true
    function decode(id) {
      const status = call({ type: 'decode', id }, 'decoded')
      if (status !== 0 && status !== 1) throw new CoreTransportError()
      return status === 0
    }
    populate(profile === 1, (step) => call({ type: 'apply', step }, 'applied'), decode)
    checkIdentity()
    pending = false
    if (call({ type: 'finish' }, 'initialized') !== 1) throw new CoreTransportError()
  } finally {
    if (pending) {
      try {
        call({ type: 'abort' }, 'aborted')
      } catch {
        // A rejected step or a closed stream has already dropped the guard.
      }
    }
    stop()
  }
}

export function createHistoryWriter(dir, identity, checkIdentity) {
  let connection = connect(dir, identity)
  let active,
    snapshot,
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
    snapshot = Symbol()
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
      if (error.code === 'stale') throw Error('stale')
      throw error
    } finally {
      active = undefined
      snapshot = undefined
    }
  }
  function change(mutation) {
    if (!active || active.change) throw Error('unexpected history write')
    active.change = mutation
  }
  function prepareAppend(target) {
    if (!active || active.change) throw Error('unexpected turn')
    checkIdentity()
    // Never reconnect here. The original process must own this exact lock.
    const result = connection.call({ type: 'prepare_turn', target }, 'checked')
    if (result === 1) return undefined // legacy projection, before publication
    if (result === 2) throw Object.assign(Error('Беседа удалена'), { code: 'ENOENT' })
    if (result === 3) throw Error('branch')
    if (result === 4) throw Error('stale')
    if (result !== 0) throw new CoreTransportError()
    const guard = snapshot
    return (turn) => {
      if (guard !== snapshot) throw Error('stale')
      change({ type: 'append', data: JSON.stringify(turn), updated: Date.now() })
    }
  }
  function receipt(job) {
    if (!active || active.receipt) throw Error('unexpected receipt')
    active.receipt = job
  }
  function job(job) {
    if (active) throw Error('nested job')
    return start().call({ type: 'job', job }, 'changed')
  }
  function matchesPath(id, branch, expected) {
    if (active) throw Error('nested path check')
    return start().call({ type: 'check_path', id, branch, expected }, 'matched') === 1
  }
  function control(input) {
    if (active) throw Error('nested queue control')
    if (input.type === 'bind') {
      const { type, ...binding } = input
      return start().call({ type: 'queue_bind', input: binding }, ['enqueue', 'hold', 'reject', 'stale'])
    }
    if (input.type === 'reselect') {
      const value = start().call({ type: 'queue_reselect', question: input.question }, 'reselect')
      if (value !== 0 && value !== 1) throw new CoreTransportError()
      return value === 1
    }
    const actions = {
      submit: ['enqueue', 'hold', 'reject'],
      cancel: ['abort', 'cancel', 'keep'],
      resume: ['resume', 'not_paused', 'blocked', 'reselect', 'reject'],
      remove: ['remove', 'active', 'dependent'],
    }
    if (!Object.hasOwn(actions, input.type)) throw new CoreTransportError()
    return start().call({ type: 'queue_control', input }, actions[input.type])
  }
  return {
    transaction,
    change,
    prepareAppend,
    receipt,
    job,
    control,
    matchesPath,
    stop,
    snapshot: () => snapshot,
  }
}
