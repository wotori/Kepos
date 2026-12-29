// Runtime-selected local transport. One private decoder per inference, never
// shared between clients or between steps in a multi-call agent task. Neither
// prompts nor endpoint/model identifiers are part of the inference handshake.
import { withCore, CoreTransportError } from './core-transport.mjs'
import { minThinkingTokens } from './strategy-settings.mjs'

const errors = new Set(['compute', 'interrupted', 'generation', 'thinking_only', 'stream_limit'])
const counter = (value) => value === null || (Number.isSafeInteger(value) && value >= 0)

// The Rust decision must stay inside the selected constraints even if an old
// binary implements a different policy. A mismatch never starts inference.
export function validatePlan(plan, settings) {
  const { limit, preview, supported, structured, threads, provider } = settings
  const allowed = preview && !structured && limit >= minThinkingTokens
  if (
    plan.type !== 'inference_ready' ||
    plan.limit !== limit ||
    plan.structured !== structured ||
    plan.thinking !== (supported ? allowed : null) ||
    plan.threads !== (provider === 'ollama' ? threads : null)
  )
    throw new CoreTransportError()
}

function validateReply({ type, events, outcome }, preview) {
  if (type !== 'provider_events' || !Array.isArray(events) || events.length > 1024)
    throw new CoreTransportError()
  for (const event of events) {
    if (!event || Object.keys(event).length !== 2) throw new CoreTransportError()
    if (
      event.kind === 'hidden' &&
      !preview &&
      Number.isSafeInteger(event.bytes) &&
      event.bytes > 0 &&
      event.bytes <= 192 * 1024
    )
      continue
    if (
      typeof event.text === 'string' &&
      event.text.length > 0 &&
      (event.kind === 'text' || (event.kind === 'preview' && preview))
    )
      continue
    throw new CoreTransportError()
  }
  if (outcome === null) return
  if (outcome?.status === 'error' && errors.has(outcome.code)) return
  if (
    outcome?.status === 'done' &&
    ['stop', 'length'].includes(outcome.reason) &&
    counter(outcome.prompt) &&
    counter(outcome.tokens)
  )
    return
  throw new CoreTransportError()
}

// Both transports use the same event validation, meter and output callbacks.
export function applyProviderEvents(reply, { signal, emit, context }, preview) {
  signal.throwIfAborted()
  validateReply(reply, !!preview)
  for (const event of reply.events) {
    signal.throwIfAborted()
    if (event.kind === 'hidden') context.addBytes(event.bytes)
    else {
      context.add(event.text)
      if (event.kind === 'text') emit(event.text)
      else preview(event.text)
    }
  }
  signal.throwIfAborted()
  if (reply.outcome?.status === 'error') throw Error(reply.outcome.code)
  return reply.outcome
}

export function providerResult(result, context) {
  const prompt = result.prompt ?? undefined
  const tokens = result.tokens ?? undefined
  return { finishReason: result.reason, usage: context.finish(prompt, tokens), tokens }
}

// Forward raw NDJSON / SSE incrementally. Never split a UTF-8 scalar or
// accumulate an entire HTTP response on the host. A decoder can carry up to
// three previous bytes into a new part. Each IPC request waits for its reply.
async function readStream(response, request, { signal, emit, context }, preview) {
  if (!response.body) throw Error('interrupted')
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  async function send(command) {
    const reply = await request(command)
    return applyProviderEvents(reply, { signal, emit, context }, preview)
  }
  try {
    for (;;) {
      signal.throwIfAborted()
      let part
      try {
        part = await reader.read()
      } catch {
        signal.throwIfAborted()
        throw Error('interrupted')
      }
      signal.throwIfAborted()
      if (part.done) {
        try {
          decoder.decode()
        } catch {
          throw Error('generation')
        }
        const result = await send({ type: 'provider_end' })
        if (!result) throw new CoreTransportError()
        return result
      }
      const bytes = part.value
      const step = 16 * 1024 - 3
      for (let offset = 0; offset < bytes.length; offset += step) {
        let chunk
        try {
          chunk = decoder.decode(bytes.subarray(offset, offset + step), { stream: true })
        } catch {
          throw Error('generation')
        }
        if (!chunk) continue
        const result = await send({ type: 'provider_data', chunk })
        if (result) return result
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function nativeProvider(call) {
  const { signal, settings, connect, thinking, context } = call
  signal.throwIfAborted()
  let result
  try {
    result = await withCore(signal, async (request, channelSignal = signal) => {
      const plan = await request({ type: 'inference', settings })
      validatePlan(plan, settings)
      channelSignal.throwIfAborted()
      const response = await connect(plan, channelSignal)
      return readStream(
        response,
        request,
        { ...call, signal: channelSignal },
        plan.thinking ? thinking : undefined,
      )
    })
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
  signal.throwIfAborted()
  return providerResult(result, context)
}
