// Compare end-to-end prompt preparation, including stdio startup and shutdown.
// Synthetic conversations only. No database, file, model or network access.
import assert from 'node:assert/strict'
import { context } from '../tree/document.mjs'
import { reserveContext } from './context-meter.mjs'
import { reserveNative } from './core-context.mjs'
import { beginNative } from './core-history.mjs'

const question = 'А с чем можно сравнить RS485?'
const system = 'Отвечай кратко'
const branch = 'root'
const signal = new AbortController().signal
const trials = 31
const rounded = (n) => Number(n.toFixed(2))

async function compare(pairs, length) {
  const turns = Array.from({ length: pairs }, (_, i) => ({
    id: String(i),
    branch,
    question: 'Вопрос ' + i + ' про RS485',
    answer: 'Ответ обычной длины для проверки. '.repeat(length),
  }))
  const chat = { turns, branches: [] }
  const repo = { prepareTurn: () => ({ snapshot: { turns, chat, branch, question, system } }) }
  const samples = [[], []]
  const rows = []
  // Alternate which path goes first. Record the first observation separately
  // and exclude three warm-up rounds from latency percentiles.
  for (let round = 0; round < trials + 3; round++) {
    const results = []
    for (const rust of [round % 2, 1 - (round % 2)]) {
      const start = performance.now()
      const job = rust
        ? await beginNative(repo, {}, signal)
        : { messages: [{ role: 'system', content: system }, ...context(chat, branch, question)] }
      const reserve = job.reserve ?? (rust ? reserveNative : reserveContext)
      const window = await reserve(job.messages, 8192, 2048, undefined, signal)
      const elapsed = performance.now() - start
      if (round >= 3) samples[rust].push(elapsed)
      if (!round)
        rows[rust] = {
          engine: rust ? 'Rust' : 'JS',
          pairs,
          firstMs: rounded(elapsed),
          inputEstimate: window.input,
          keptPairs: (window.messages.length - 2) / 2,
          recalled: window.recalled ?? 0,
          reply: window.limit,
        }
      results[rust] = window
    }
    const [js, native] = results
    assert.deepEqual(native.messages[0], js.messages[0])
    assert.equal(native.messages.length, js.messages.length)
    assert.equal(native.limit, js.limit)
    // Only the oldest retained user message can have a prefix.
    if (native.recalled) {
      assert.ok(native.messages[1].content.endsWith(js.messages[1].content))
      assert.deepEqual(native.messages.slice(2), js.messages.slice(2))
    } else assert.deepEqual(native.messages, js.messages)
  }
  return rows.map((row, i) => {
    const times = samples[i].sort((a, b) => a - b)
    const percentile = (fraction) => rounded(times[Math.ceil(times.length * fraction) - 1])
    return { ...row, p50Ms: percentile(0.5), p95Ms: percentile(0.95) }
  })
}

console.log(
  'Synthetic prompt preparation · ' +
    process.platform +
    ' ' +
    process.arch +
    ' · ' +
    trials +
    ' samples · no inference',
)
const rows = []
for (const [pairs, length] of [
  [0, 0],
  [12, 5],
  [200, 5],
  [200, 26],
])
  rows.push(...(await compare(pairs, length)))
console.table(rows)
