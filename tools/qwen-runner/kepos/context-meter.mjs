// The streaming APIs generally expose exact token counts only at completion.
// UTF-8 bytes / 3 is a heuristic for mixed code and prose, not a tokenizer.
export const estimateTokens = (text) => Math.ceil(Buffer.byteLength(text) / 3)
export const estimatePrompt = (messages) =>
  80 + messages.reduce((total, message) => total + estimateTokens(message.content) + 16, 0)

const valid = (n) => Number.isSafeInteger(n) && n >= 0

/** Per inference, including structured calls. Only numbers leave the adapter. */
export function contextMeter(report, capacity, input, limit, omitted) {
  if (!report || !valid(capacity) || !capacity) return
  let bytes = 0
  let next = 0
  function publish(prompt, generated) {
    report({
      capacity,
      input: valid(prompt) ? prompt : input,
      output: valid(generated) ? generated : Math.ceil(bytes / 3),
      limit,
      omitted,
      estimated: !valid(prompt) || !valid(generated),
    })
    next = performance.now() + 200
  }
  publish()
  return {
    add(chunk) {
      bytes += Buffer.byteLength(chunk)
      if (performance.now() >= next) publish()
    },
    finish: publish,
  }
}
