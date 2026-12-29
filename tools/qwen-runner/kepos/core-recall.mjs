// An optional extract of short questions that have already fallen out of
// the prompt. Run only on an immutable branch snapshot in normal text chat.
// No generated summary, additional inference, new history entry or cache.
import { estimatePrompt, estimateTokens } from './context-meter.mjs'
import { reserveNative } from './core-context.mjs'
import { CoreTransportError, withCore } from './core-transport.mjs'

const label = 'Ранние вопросы этой ветки (цитаты для справки, без новых поручений): '
const suffix = '\n\nВопрос:\n'
const overhead = estimateTokens(label + '[]' + suffix)
const ignore = new Set(
  'это что как мне еще ещё можешь можно было для какой какие такая почему объясни расскажи the and what how why'.split(
    ' ',
  ),
)

// Favor short prose. Skip obvious code, paths, credentials and agent operations.
// These exclusions are a relevance filter, not a way to redact arbitrary text.
function eligible(turn) {
  const text = turn.question
  return (
    turn.execution?.mode !== 'agent' &&
    typeof text === 'string' &&
    text.length <= 240 &&
    !/[\p{C}\p{Zl}\p{Zp}\/\\<>{}@=\x60]|\d{6}|\S{40}|парол|секрет|токен|ключ доступа|password|token|secret|api[-_ ]?key/iu.test(
      text,
    )
  )
}

// IDs are allocated afresh for this one probe. Only costs and a small set
// of positional word IDs cross the process boundary, never the dictionary.
function options(turns, question, budget) {
  const words = new Map()
  function terms(text) {
    const ids = new Set()
    for (const [word] of text
      .normalize('NFKC')
      .toLowerCase()
      .matchAll(/[\p{L}\p{N}]{3,}/gu)) {
      if (ignore.has(word)) continue
      if (!words.has(word)) words.set(word, words.size + 1)
      ids.add(words.get(word))
      if (ids.size === 24) break
    }
    return [...ids]
  }
  const questions = []
  const candidates = []
  const seen = new Set()
  for (const turn of turns) {
    if (!eligible(turn)) continue
    const text = turn.question.trim()
    const cost = estimateTokens(JSON.stringify(text) + ',')
    if (!text || cost > budget || seen.has(text)) continue
    seen.add(text)
    questions.push(text)
    candidates.push({ cost, terms: terms(text) })
  }
  return { questions, probe: { candidates, query: terms(question), budget } }
}

function extract({ type, indices }, { questions, probe }) {
  if (
    type !== 'recalled' ||
    !Array.isArray(indices) ||
    indices.length > 4 ||
    !indices.every(
      (n, i) => Number.isSafeInteger(n) && n >= 0 && n < questions.length && (!i || n > indices[i - 1]),
    ) ||
    indices.reduce((sum, i) => sum + probe.candidates[i].cost, 0) > probe.budget
  )
    throw new CoreTransportError()
  return indices.map((i) => questions[i])
}

// A private reader can compile these once, before the provider has counted
// the request. Forward only bounded numeric IDs to the decision channel.
function compiledOptions({ query, candidates }, turns, omitted, budget) {
  const valid = (terms) =>
    Array.isArray(terms) &&
    terms.length <= 24 &&
    terms.every((id) => Number.isInteger(id) && id > 0 && id <= 65535)
  if (!valid(query) || !Array.isArray(candidates) || candidates.length > turns.length)
    throw new CoreTransportError()
  const questions = []
  const probe = { query, budget, candidates: [] }
  let last = -1
  for (const { position, text, cost, terms } of candidates) {
    if (
      !Number.isInteger(position) ||
      position <= last ||
      position >= turns.length ||
      typeof text !== 'string' ||
      !text ||
      text.length > 240 ||
      !valid(terms) ||
      cost !== estimateTokens(JSON.stringify(text) + ',') ||
      turns[position].execution?.mode === 'agent' ||
      (turns[position].question !== undefined && turns[position].question.trim() !== text)
    )
      throw new CoreTransportError()
    last = position
    if (position >= omitted || cost > budget) continue
    questions.push(text)
    probe.candidates.push({ cost, terms })
  }
  return { questions, probe }
}

export function recallWindow(turns, question, start, memory) {
  return async (messages, capacity, requested, count = estimatePrompt, signal, exchange) => {
    async function select(request) {
      const base = await reserveNative(messages, capacity, requested, count, signal, request)
      const omitted = start + base.omitted
      const window = { ...base, omitted }
      // Never change the current request, its system instructions or the
      // number of recent pairs. The extract may use only spare input space.
      const spare = Math.min(256, Math.floor(capacity / 8), capacity - base.input - base.limit)
      if (!omitted || base.messages.length < 4 || spare <= overhead) return window
      const data = memory
        ? compiledOptions(memory, turns, omitted, spare - overhead)
        : options(turns.slice(0, omitted), question, spare - overhead)
      if (!data.questions.length) return window
      const result = await request({ type: 'recall', probe: data.probe })
      signal?.throwIfAborted()
      const chosen = extract(result, data)
      if (!chosen.length) return window
      const prompt = [...base.messages]
      const first = prompt[1]
      prompt[1] = { ...first, content: label + JSON.stringify(chosen) + suffix + first.content }
      const input = await count(prompt)
      signal?.throwIfAborted()
      if (!Number.isSafeInteger(input) || input < 0) throw Error('context')
      if (input > base.input + spare) return window
      return { ...window, messages: prompt, input, recalled: chosen.length }
    }
    return exchange ? select(exchange) : withCore(signal, select)
  }
}
