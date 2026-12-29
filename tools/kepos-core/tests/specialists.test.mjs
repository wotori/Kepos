// Real task workflow, editor, budget and multiplexed Rust transport. Only the
// model, smoke check and destination are fixtures. Never execute the draft.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { bindCore, createCoreHost } from '../../qwen-runner/kepos/core-transport.mjs'
import { harness } from '../../qwen-runner/kepos/harness.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'

const source = '# unrelated-secret\ndef f(n):\n    return n + 4\n'
const question = 'Исправь demo.py, прибавь 5 вместо 4 и проверь запуск'
const ok = JSON.stringify({ verdict: 'ok' })

async function exercise(
  t,
  {
    mode = 'parallel',
    power = {},
    maxCalls = 8,
    maxOutput = 32768,
    respond,
    abort,
    wrong = false,
    editProfile,
  } = {},
) {
  const host = createCoreHost()
  t.after(() => host.stop())
  const events = [],
    checks = [],
    writes = [],
    readers = [],
    diagnostics = []
  let active = 0,
    peak = 0
  const data = { question, model: 'fake' }
  const prompts = []
  const emit = (event) => events.push(event)
  async function generate(model, messages, signal, chunk, limit, meter, { properties }) {
    assert.equal(model, 'fake')
    meter.bindModel('pinned-model')
    const result = {
      usage: { input: 80, output: 10, estimated: false },
      energy: { mode: 'standard', seconds: 1, samples: 1, wh: 0.1 },
    }
    if (properties.tool) chunk(JSON.stringify({ tool: 'edit' }))
    else if (properties.action) {
      const input = JSON.parse(messages.at(-1).content)
      prompts.push({ system: messages[0].content, keys: Object.keys(input) })
      diagnostics.push(input.diagnostic)
      chunk(
        JSON.stringify({
          action: 'replace_exact',
          start: 0,
          end: 0,
          old: input.revision ? '6' : '4',
          new: wrong && !input.revision ? '6' : '5',
        }),
      )
    } else {
      const index = readers.length
      readers.push({ messages, limit, schema: properties.verdict.enum })
      peak = Math.max(peak, ++active)
      try {
        const fit = await meter.reserve(messages, 4096, limit, undefined, signal)
        assert.equal(fit.limit, limit)
        await sleep(6)
        const value = await respond?.({ index, signal, meter, limit, result, budget })
        chunk(value ?? ok)
      } finally {
        active--
      }
    }
    return result
  }
  const budget = taskBudget({
    model: data.model,
    generate,
    emit,
    power,
    maxCalls,
    maxOutput,
    signal: abort?.signal,
  })
  const file = {
    name: 'demo.py',
    source,
    validate() {},
    commit(target, text) {
      writes.push(text)
      return { name: 'demo.py', version: 'a'.repeat(64) }
    },
  }
  const task = await bindCore(
    { ...host, editReview: mode },
    harness,
  )({
    rust: true,
    data,
    files: { action: () => file },
    budget,
    emit,
    agent: { mode: 'agent', strategy: 'repair', maxRepairs: 1, checkSeconds: 1, editProfile },
    messages: [
      { role: 'system', content: 'private-system' },
      { role: 'user', content: 'other-private' },
      { role: 'assistant', content: 'private-answer' },
      { role: 'user', content: question },
    ],
    check: async ({ source }) => {
      checks.push(source)
      return { status: 'ok', detail: 'OK' }
    },
  })
  assert.equal(active, 0)
  assert.deepEqual(writes, [])
  const receipt = task.finish({ id: 'target', branch: 'root' })
  assert.doesNotMatch(
    JSON.stringify({ events, receipt }),
    /unrelated-secret|private-answer|return n|private-failure/,
  )
  return {
    events,
    checks,
    writes,
    readers,
    diagnostics,
    prompts,
    stats: budget.snapshot(),
    receipt,
    peak,
    energy: task.energy,
  }
}

test('editor profiles change instructions and ordering without changing tools or permissions', async (t) => {
  const baseline = await exercise(t, { mode: null })
  const precise = await exercise(t, { mode: null, editProfile: 'precise-v1' })
  assert.deepEqual(baseline.writes, precise.writes)
  assert.equal(precise.prompts[0].keys.at(-1), 'request')
  assert.equal(baseline.prompts[0].keys[0], 'request')
  assert.ok(precise.prompts[0].system.startsWith(baseline.prompts[0].system))
  assert.match(precise.prompts[0].system, /old и new должны отличаться/)
  const invalid = await exercise(t, { editProfile: 'unknown' })
  assert.equal(invalid.prompts.length, 0)
  assert.deepEqual(invalid.writes, [])
})

test('two isolated specialists share a revision and publish exactly once after the host check', async (t) => {
  const single = await exercise(t, { mode: null })
  const duo = await exercise(t, { maxOutput: 99 })
  assert.equal(single.stats.calls, 2)
  assert.equal(single.peak, 0)
  assert.equal(duo.peak, 2)
  assert.equal(duo.stats.calls, 4)
  assert.equal(duo.stats.parts, 1)
  assert.equal(duo.stats.input, 320)
  assert.equal(duo.stats.output, 40)
  assert.equal(duo.energy, undefined)
  assert.deepEqual(duo.writes, [source.replace('4', '5')])
  assert.deepEqual(duo.checks, single.checks)
  assert.deepEqual(duo.writes, single.writes)
  const [a, b] = duo.readers
  assert.deepEqual(a.schema, ['ok', 'wrong_change', 'missing_change'])
  assert.deepEqual(b.schema, ['ok', 'syntax', 'regression'])
  for (const { messages, limit } of duo.readers) {
    assert.equal(limit, 39)
    assert.equal(messages.length, 2)
    assert.deepEqual(JSON.parse(messages[1].content), {
      request: question,
      changes: [{ line: 3, before: '    return n + 4', after: '    return n + 5' }],
    })
  }
})

test('serial hosts, eco and balanced never overlap model calls', async (t) => {
  for (const opts of [
    { mode: 'serial' },
    { power: { mode: 'eco', limit: 64 } },
    { power: { mode: 'balanced' } },
  ]) {
    const run = await exercise(t, opts)
    assert.equal(run.peak, 1)
    assert.equal(run.energy.samples, 4)
    assert.equal(run.writes.length, 1)
  }
})

test('the same mistaken edit is corrected using one shared repair and fresh votes', async (t) => {
  const single = await exercise(t, { mode: null, wrong: true })
  const run = await exercise(t, {
    wrong: true,
    respond: ({ index }) => (index === 0 ? '{"verdict":"wrong_change"}' : ok),
  })
  assert.deepEqual(single.writes, [source.replace('4', '6')])
  assert.deepEqual(run.writes, [source.replace('4', '5')])
  assert.deepEqual(run.checks, run.writes)
  assert.equal(run.stats.calls, 7)
  assert.equal(run.stats.repairs, 1)
  assert.match(run.diagnostics[1], /противоречит запросу/)
  assert.equal(run.readers.length, 4)
  assert.doesNotMatch(run.readers[2].messages[1].content, /return n \+ 6/)
  const reject = await exercise(t, {
    wrong: true,
    respond: ({ index }) => (index % 2 ? '{"verdict":"regression"}' : ok),
  })
  assert.deepEqual(reject.writes, [])
  assert.deepEqual(reject.checks, [])
  assert.equal(reject.stats.repairs, 1)
})

test('insufficient budget will not launch even one reviewer or execute the candidate', async (t) => {
  for (const opts of [{ maxCalls: 3 }, { maxOutput: 67 }]) {
    const run = await exercise(t, opts)
    assert.equal(run.stats.calls, 2)
    assert.deepEqual(run.readers, [])
    assert.deepEqual(run.checks, [])
    assert.deepEqual(run.writes, [])
    assert.match(run.receipt.text, /48 токенов/)
  }
})

test('an invalid vote aborts its sibling and retains the exclusive budget until cleanup', async (t) => {
  let cancelled = false
  const run = await exercise(t, {
    respond: async ({ index, signal, budget }) => {
      if (index === 0) return '{"verdict":"ok","source":"private-failure"}'
      if (!signal.aborted) await sleep(1000, undefined, { signal }).catch(() => {})
      cancelled = signal.aborted
      await assert.rejects(
        budget.generate([], () => {}),
        /ещё не завершён/,
      )
      return ok
    },
  })
  assert.equal(cancelled, true)
  assert.equal(run.stats.calls, 4)
  assert.deepEqual(run.writes, [])
  assert.deepEqual(run.checks, [])
})

test('provider overrun, invalid role verdict, truncation or changed model cannot authorize a draft', async (t) => {
  for (const respond of [
    ({ limit, result }) => {
      result.usage.output = limit + 1
    },
    ({ index }) => (index === 0 ? '{"verdict":"syntax"}' : ok),
    ({ result }) => {
      result.finishReason = 'length'
    },
    ({ meter }) => {
      meter.bindModel('replacement')
    },
  ]) {
    const run = await exercise(t, { respond })
    assert.deepEqual(run.writes, [])
    assert.deepEqual(run.checks, [])
  }
})

test('owner cancellation drains both active specialist calls', async (t) => {
  const abort = new AbortController()
  let started = 0,
    stopped = 0
  await assert.rejects(
    exercise(t, {
      abort,
      respond: async ({ signal }) => {
        if (++started === 2) abort.abort()
        try {
          await sleep(1000, undefined, { signal })
        } finally {
          if (signal.aborted) stopped++
        }
      },
    }),
    { name: 'AbortError' },
  )
  assert.equal(stopped, 2)
})
