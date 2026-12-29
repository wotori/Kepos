// Production local Rust hosts use one cancellable process per inference.
// The existing owner still holds the model slot and the task budget. It
// checks the model binding before transmitting any message data.
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { llamaDescriptor, defaultChatTokens } from '../local.mjs'
import { contextMeter } from './context-meter.mjs'
import { reserveNative } from './core-context.mjs'
import { CoreTransportError, maxBytes } from './core-wire.mjs'
import { validatePlan, applyProviderEvents, providerResult } from './core-provider.mjs'
import { measured } from './power.mjs'

const binary = fileURLToPath(new URL('../../kepos-core/target/release/kepos-infer', import.meta.url))
const options = { shell: false, env: {}, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
const valid = (value) => {
  if (!value) throw new CoreTransportError()
}
const known = new Set(['not_installed', 'model_changed', 'vision', 'context', 'interrupted', 'generation'])

function parse(line) {
  try {
    const value = JSON.parse(line)
    if (value && typeof value.type === 'string') return value
  } catch {}
  throw new CoreTransportError()
}

function greeting(value) {
  valid(value.type === 'inference_worker' && value.v === 1 && Object.keys(value).length === 2)
}

export function checkInferenceBinary() {
  const result = spawnSync(binary, ['probe'], {
    ...options,
    timeout: 5000,
    maxBuffer: 1024,
    encoding: 'utf8',
  })
  valid(result.status === 0)
  greeting(parse(result.stdout))
}

async function* frames(stream) {
  let pending = ''
  stream.setEncoding('utf8')
  for await (const part of stream) {
    pending += part
    let at
    while ((at = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, at)
      pending = pending.slice(at + 1)
      valid(Buffer.byteLength(line) <= maxBytes)
      yield parse(line)
    }
    valid(Buffer.byteLength(pending) <= maxBytes)
  }
  valid(!pending)
}

async function withWorker(launch, signal, use) {
  signal.throwIfAborted()
  const child = launch(binary, ['stdio'], options)
  const closed = new Promise((resolve) => {
    child.once('close', (code) => resolve(code))
    child.once('error', () => resolve(null))
  })
  // EPIPE is reported by the write callback. Never forward diagnostics.
  child.stdin.on('error', () => {})
  const abort = () => child.kill('SIGKILL')
  signal.addEventListener('abort', abort, { once: true })
  const lines = frames(child.stdout)
  async function next() {
    const { value, done } = await lines.next()
    signal.throwIfAborted()
    valid(!done)
    if (value.type === 'failed') {
      valid(typeof value.code === 'string' && (known.has(value.code) || /^api_[1-5]\d\d$/.test(value.code)))
      throw Error(value.code)
    }
    return value
  }
  async function send(command) {
    signal.throwIfAborted()
    // Rust strings, like provider tokenizers, accept only Unicode scalar
    // values. A JS excerpt or an imported answer can end at a half-surrogate.
    const line = JSON.stringify(command, (_, v) => (typeof v === 'string' ? v.toWellFormed() : v))
    if (Buffer.byteLength(line) > 24 * 1024 * 1024) throw Error('context')
    await new Promise((resolve, reject) =>
      child.stdin.write(line + '\n', (error) => (error ? reject(new CoreTransportError()) : resolve())),
    )
    return next()
  }
  try {
    greeting(await next())
    const value = await use(send, next)
    valid((await lines.next()).done && (await closed) === 0)
    signal.throwIfAborted()
    return value
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
    if (child.exitCode === null && child.signalCode === null) abort()
    child.stdin.destroy()
    child.stdout.destroy()
    await closed
  }
}

// The injected decoder path remains available to embedded hosts that own
// their transport. The local launchers never fall back or replay a POST.
export const localInference = createLocalInference(spawn)

export function createLocalInference(launch) {
  return async function infer(
    id,
    messages,
    parent,
    emit,
    maxTokens = defaultChatTokens(id),
    meter,
    schema,
    reserve = reserveNative,
  ) {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(300000)])
    const ollama = id.startsWith('ollama:')
    if (!ollama && id !== 'llama' && !id.startsWith('llama:')) throw Error('not_installed')
    const target = ollama
      ? { provider: 'ollama', name: id.slice(7), vision: !!messages.at(-1)?.images }
      : { provider: 'llama' }
    return withWorker(launch, signal, async (send, next) => {
      const hello = await send({ type: 'open', target })
      const info = hello.identity
      valid(
        hello.type === 'connected' &&
          info &&
          typeof info.model === 'string' &&
          info.model &&
          typeof info.supported === 'boolean' &&
          Number.isSafeInteger(info.capacity) &&
          info.capacity > 0,
      )
      if (ollama) {
        valid(info.model === target.name && typeof info.digest === 'string' && info.capacity === 8192)
        meter?.bindModel?.(id + ':' + info.digest)
      } else {
        valid(info.digest === null && info.supported)
        const current = llamaDescriptor(info.model).id
        if (id !== 'llama' && current !== id) throw Error('model_changed')
        meter?.bindModel?.(current)
      }
      async function count(prompt) {
        const row = await send({ type: 'count', parts: prompt.map((m) => m.content) })
        valid(row.type === 'counted' && Number.isSafeInteger(row.tokens) && row.tokens >= 0)
        return row.tokens
      }
      const { capacity, supported } = info
      const window = await reserve(messages, capacity, maxTokens, ollama ? undefined : count, signal)
      const context = contextMeter(
        meter?.context,
        capacity,
        window.input,
        window.limit,
        window.omitted,
        window.recalled,
      )
      const thinking = !schema ? meter?.thinking : undefined
      const request = {
        limit: window.limit,
        structured: !!schema,
        preview: !!thinking,
        threads: meter?.power?.threads ?? null,
      }
      const plan = await send({ type: 'prepare', options: request })
      validatePlan(plan, { ...request, provider: target.provider, supported })
      async function run() {
        let reply = await send({ type: 'generate', payload: { messages: window.messages, schema } })
        for (;;) {
          const result = applyProviderEvents(
            reply,
            { signal, emit, context },
            plan.thinking ? thinking : undefined,
          )
          if (result) return providerResult(result, context)
          reply = await next()
        }
      }
      if (!meter) return run()
      let result
      const stats = await measured(meter.power, meter.report, async () => {
        result = await run()
        return result.tokens
      })
      return { ...result, ...stats }
    })
  }
}
