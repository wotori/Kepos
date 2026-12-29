// Keep tokenization with the provider. Rust decides whether another complete
// pair should be evicted and how much output is affordable. Only counters cross
// this boundary, never the chat, an image, or the user's file.
import { estimatePrompt } from './context-meter.mjs'
import { withCore, CoreTransportError } from './core-transport.mjs'

const valid = (n) => Number.isSafeInteger(n) && n >= 0
function removablePairs(prompt) {
  let pairs = 0
  for (let i = 1; i + 2 < prompt.length; i += 2) {
    if (prompt[i].role !== 'user' || prompt[i + 1].role !== 'assistant') break
    pairs++
  }
  return pairs
}

export async function reserveNative(messages, capacity, requested, count = estimatePrompt, signal, exchange) {
  signal?.throwIfAborted()
  if (!valid(capacity) || !valid(requested) || !requested) throw Error('context')
  const prompt = [...messages]
  const pairs = removablePairs(prompt)
  if (pairs > 65535) throw Error('context')
  async function select(request) {
    for (let omitted = 0; omitted <= pairs; omitted++) {
      signal?.throwIfAborted()
      const input = await count(prompt)
      signal?.throwIfAborted()
      if (!valid(input)) throw Error('context')
      const decision = await request({
        type: 'reserve',
        probe: { input, capacity, requested, remaining_pairs: pairs - omitted },
      })
      if (decision.type === 'too_long') throw Error('context')
      if (decision.type === 'drop_pair' && omitted < pairs) {
        prompt.splice(1, 2)
        continue
      }
      const { limit } = decision
      if (decision.type !== 'fit' || !valid(limit) || !limit || limit > requested || limit > capacity - input)
        throw new CoreTransportError()
      return { messages: prompt, input, limit, omitted }
    }
    throw new CoreTransportError()
  }
  return exchange ? select(exchange) : withCore(signal, select)
}
