// One private process per interaction. Only the local host can opt in. The model
// and HTTP clients never select an executable, arguments or environment.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const binary =
  fileURLToPath(new URL('../../kepos-core/target/release/kepos-core', import.meta.url)) +
  (process.platform === 'win32' ? '.exe' : '')
const maxBytes = 256 * 1024 // UTF-8 bytes per JSON value, excluding the final LF
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const isEvent = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  typeof value.type === 'string' &&
  value.type.trim().length > 0

// Neither parse errors (which may quote the source) nor subprocess diagnostics
// belong in a conversation, a progress event or the durable task journal.
export class CoreTransportError extends Error {
  constructor() {
    super('Не удалось связаться с ядром Kepos. Проверьте сборку Rust.')
    this.name = 'CoreTransportError'
  }
}

// The injection seam is for local fixtures. Production callers use the
// fixed withCore/checkCore exports below.
export function createCoreTransport(launch = spawn, timeoutMs = 5000, startupMs = timeoutMs) {
  async function withCore(signal, use) {
    if (signal?.aborted) throw new CoreTransportError()
    let child
    try {
      child = launch(binary, ['stdio'], {
        shell: false,
        windowsHide: true,
        env: {},
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      throw new CoreTransportError()
    }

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
    const required = [
      'edit',
      'generate',
      'lineage',
      'reserve',
      'recall',
      'admit',
      'plan',
      'batch',
      'compare_screen',
      'recover',
      'schedule',
      'resolve',
      'inference',
      'provider_stream',
      'reflect',
      'partition',
    ]
    if (
      reply.type !== 'capabilities' ||
      Object.keys(reply).length !== 2 ||
      !Array.isArray(reply.features) ||
      !reply.features.every((feature) => typeof feature === 'string') ||
      !required.every((feature) => reply.features.includes(feature))
    )
      throw new CoreTransportError()
  }
  return { withCore, checkCore }
}

// A freshly built executable can take longer to start under concurrent
// load. Keep the per-message and clean-exit deadlines short. Owner abort
// and the total task deadline remain in force during startup.
export const { withCore, checkCore } = createCoreTransport(spawn, 5000, 15000)
