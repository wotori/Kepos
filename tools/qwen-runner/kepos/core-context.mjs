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

export async function reserveNative(
  messages,
  capacity,
  requested,
  count = estimatePrompt,
  signal,
  exchange,
  compact,
) {
  signal?.throwIfAborted()
  if (!valid(capacity) || !valid(requested) || !requested) throw Error('context')
  const prompt = [...messages]
  const pairs = removablePairs(prompt)
  if (pairs > 65535) throw Error('context')
  async function select(request) {
    let omitted = 0,
      level = 0,
      input
    for (;;) {
      signal?.throwIfAborted()
      input ??= await count(prompt)
      signal?.throwIfAborted()
      if (!valid(input)) throw Error('context')
      const adjustable = compact && level < 3 && omitted === pairs
      const decision = await request({
        type: adjustable ? 'reserve_tool' : 'reserve',
        probe: { input, capacity, requested, remaining_pairs: pairs - omitted },
      })
      signal?.throwIfAborted()
      if (decision.type === 'too_long') throw Error('context')
      if (decision.type === 'drop_pair' && omitted < pairs) {
        prompt.splice(1, 2)
        input = undefined
        omitted++
        continue
      }
      if (decision.type === 'reduce_view' && adjustable) {
        // The current operation owns this callback. No provider or model
        // text can request a smaller view or replace the system message.
        if (prompt.length !== 2 || prompt[0].role !== 'system' || prompt[1].role !== 'user')
          throw new CoreTransportError()
        let content
        do {
          content = await compact(++level)
          signal?.throwIfAborted()
          if (typeof content !== 'string' || !content) throw new CoreTransportError()
        } while (content === prompt[1].content && level < 3)
        if (content !== prompt[1].content) {
          prompt[1] = { ...prompt[1], content }
          input = undefined
        }
        continue
      }
      const { limit } = decision
      if (decision.type !== 'fit' || !valid(limit) || !limit || limit > requested || limit > capacity - input)
        throw new CoreTransportError()
      return { messages: prompt, input, limit, omitted }
    }
  }
  return exchange ? select(exchange) : withCore(signal, select)
}
