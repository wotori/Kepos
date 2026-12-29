// An owner opens only its validated conversation directory, independently for
// each child. No paths travel in events. The parent's copy must be closed even
// on spawn failure so OS cleanup on child death can always release the lock.
import { spawn, spawnSync } from 'node:child_process'
import { constants, closeSync, existsSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreHost } from './core-host.mjs'
import { binary, CoreTransportError } from './core-wire.mjs'

// Keep the inherited open file description until HTTP has stopped serving.
// Never unlink it. A replacement inode would let a second scheduler start.
export function leaseProfile(directory, required) {
  if (!required && !existsSync(binary)) return () => {}
  const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants
  const fd = openSync(join(directory, '.owner.lock'), O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
  try {
    const { status } = spawnSync(binary, ['lease'], {
      env: {}, timeout: 5000, stdio: [fd, 'ignore', 'ignore'],
    })
    if (status === 2) throw Error('Профиль занят. Откройте уже запущенный Kepos.')
    if (status !== 0) throw new CoreTransportError()
    return () => closeSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function createOwnerCore(directory, launch = spawn) {
  const host = createCoreHost((binary, args, options) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const info = fstatSync(fd)
      if (!info.isDirectory() || info.uid !== process.getuid()) throw new CoreTransportError()
      return launch(binary, [...args, '--model-slot'], { ...options, stdio: [...options.stdio, fd] })
    } finally {
      closeSync(fd)
    }
  })
  const slot = modelSlot(host)
  return {
    ...host,
    slot,
    async checkCore() {
      await host.checkCore()
      await slot.busy()
    },
  }
}

function modelSlot(host) {
  let pending, probe
  const contended = Symbol('slot_busy')
  // Local priority is resolved by modelRuntime. An interrupted background
  // call needs a moment to release its channel before its successor starts.
  // Across processes, a contended slot returns immediately, without waiting
  // on a second owner's model request.
  function run(signal, onBusy, use) {
    const previous = pending
    async function acquire() {
      signal?.throwIfAborted()
      // Keep the lock until the host has finished unwinding cancellation.
      return host.withCore(undefined, async (send, lifetime) => {
        const result = await send({ type: 'acquire_slot' })
        if (Object.keys(result).length !== 1) throw new CoreTransportError()
        if (result.type === 'slot_busy') return contended
        if (result.type !== 'slot_acquired') throw new CoreTransportError()
        const operation = signal ? AbortSignal.any([signal, lifetime]) : lifetime
        operation.throwIfAborted()
        return use(operation)
      })
    }
    async function start() {
      if (previous) await previous
      let result = await acquire()
      // Another host may have been inside a short shared probe. Retry only
      // a confirmed refusal. The provider callback can run at most once.
      if (result === contended) result = await acquire()
      return result === contended ? onBusy() : result
    }
    const task = start()
    const released = task.then(clear, clear)
    function clear() {
      if (pending === released) pending = undefined
    }
    pending = released
    return task
  }
  return {
    run,
    busy() {
      if (pending) return true
      probe ??= host
        .withCore(undefined, async (send) => {
          const result = await send({ type: 'probe_slot' })
          if (Object.keys(result).length !== 1 || !['slot_busy', 'slot_free'].includes(result.type))
            throw new CoreTransportError()
          return result.type === 'slot_busy'
        })
        .finally(() => {
          probe = undefined
        })
      return probe
    },
  }
}
