// The streaming APIs generally expose exact token counts only at completion.
// UTF-8 bytes / 3 is a heuristic for mixed code and prose, not a tokenizer.
export const estimateTokens = (text) => Math.ceil(Buffer.byteLength(text) / 3)
export const estimatePrompt = (messages) =>
  80 + messages.reduce((total, message) => total + estimateTokens(message.content) + (message.images?.length ?? 0) * 1024 + 16, 0)

const valid = (n) => Number.isSafeInteger(n) && n >= 0

/** Per inference, including structured calls. Only numbers leave the adapter. */
export function contextMeter(report, capacity, input, limit, omitted, recalled) {
  if (!valid(capacity) || !capacity) throw Error('context')
  let bytes = 0
  let next = 0
  function publish(prompt, generated) {
    const point = {
      capacity,
      input: valid(prompt) ? prompt : input,
      output: valid(generated) ? generated : Math.ceil(bytes / 3),
      limit,
      omitted,
      ...(recalled ? { recalled } : {}),
      estimated: !valid(prompt) || !valid(generated),
    }
    report?.(point)
    next = performance.now() + 200
    return { input: point.input, output: point.output, estimated: point.estimated }
  }
  publish()
  function addBytes(amount) {
    if (!valid(amount)) throw Error('context')
    bytes += amount
    if (performance.now() >= next) publish()
  }
  return {
    add: chunk => addBytes(Buffer.byteLength(chunk)),
    addBytes,
    finish: publish,
  }
}

// Preserve the instructions, latest request and all its required inputs.
// Only whole historical user/assistant pairs may be dropped. A constrained
// model may return a shorter part, but never silently truncate the source.
export async function reserveContext(messages, capacity, requested, count = estimatePrompt) {
  if (!valid(capacity) || !valid(requested) || !requested) throw Error('context')
  const prompt = [...messages]
  // The requested length is an upper bound. Even when it exceeds this
  // model's window, keep space for recent conversation before evicting.
  const reserve = Math.min(requested, Math.floor(capacity / 2))
  let input = await count(prompt)
  while (
    input + reserve > capacity &&
    prompt.length >= 4 &&
    prompt[1].role === 'user' &&
    prompt[2].role === 'assistant'
  ) {
    prompt.splice(1, 2)
    input = await count(prompt)
  }
  if (!valid(input) || capacity - input < Math.min(requested, 160)) throw Error('context')
  return {
    messages: prompt,
    input,
    limit: Math.min(requested, capacity - input),
    omitted: (messages.length - prompt.length) / 2,
  }
}
