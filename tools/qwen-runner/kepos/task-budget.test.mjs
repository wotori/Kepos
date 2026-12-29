import { test } from 'node:test'
import assert from 'node:assert/strict'
import { taskBudget, BudgetError, taskLimits } from './task-budget.mjs'
import { reserveContext } from './context-meter.mjs'
import { generateSource, harness } from './harness.mjs'
import { streamChat } from '../local.mjs'

const model = 'ollama:local'
const messages = [
  { role: 'system', content: 'policy' },
  { role: 'user', content: 'private prompt' },
]
const power = { mode: 'standard', limit: 2048 }
const usage = (output) => ({ input: 37, output, estimated: false })
const signal = () => new AbortController().signal

test('per-task counters span routing, continuation and repair and constrain the final output allowance', async () => {
  const events = [],
    limits = []
  const work = taskBudget({
    model,
    power,
    signal: signal(),
    emit: (e) => events.push(e),
    maxOutput: 22,
    generate: async (selected, prompt, _, emit, limit) => {
      assert.equal(selected, model)
      limits.push(limit)
      const tokens = Math.min(limit, 6)
      emit('private answer')
      return {
        finishReason: limits.length === 2 ? 'length' : 'stop',
        usage: usage(tokens),
        energy: { mode: 'standard', seconds: 2, samples: 3, tokens, wh: 0.01, source: 'battery' },
      }
    },
  })
  for (const phase of ['route', 'draft', 'part', 'repair'])
    await work.generate(messages, () => {}, 64, undefined, phase)
  assert.deepEqual(limits, [22, 16, 10, 4])
  const { elapsedMs, ...result } = work.snapshot()
  assert.deepEqual(result, {
    calls: 4,
    maxCalls: taskLimits.maxCalls,
    parts: 3,
    repairs: 1,
    input: 148,
    output: 22,
    maxOutput: 22,
    estimated: false,
  })
  assert.ok(elapsedMs >= 0)
  assert.deepEqual(work.energy(), {
    mode: 'standard',
    seconds: 8,
    samples: 12,
    tokens: 22,
    wh: 0.04,
    source: 'battery',
  })
  assert.doesNotMatch(JSON.stringify(events), /private/)
  await assert.rejects(
    work.generate(messages, () => {}),
    /лимит токенов/,
  )
  assert.equal(limits.length, 4)
})

test('continuations of different project files share one call limit and unknown usage stays approximate', async () => {
  const work = taskBudget({
    model,
    power,
    maxCalls: 2,
    generate: async (_, prompt, _signal, emit) => {
      const task = JSON.parse(prompt.at(-1).content)
      if (!task.checkpoint) {
        emit('{"source":"x = 2\\npr')
        return { finishReason: 'length' }
      }
      assert.equal(task.checkpoint.tail, 'x = 2\n')
      emit(JSON.stringify({ source: 'print(x)\n' }))
      return { finishReason: 'stop', energy: { mode: 'standard', seconds: 2, samples: 0 } }
    },
  })
  const props = { budget: work, request: 'задание', power }
  assert.equal(await generateSource({ ...props, name: 'part1.py' }), 'x = 2\nprint(x)\n')
  await assert.rejects(generateSource({ ...props, name: 'part2.py' }), /лимит вызовов/)
  assert.equal(work.snapshot().calls, 2)
  assert.equal(work.snapshot().estimated, true)
  assert.ok(work.snapshot().output > 0)
  assert.equal(work.energy(), undefined)
})

test('budget rejects concurrent calls, propagates cancellation and checks the deadline synchronously', async (t) => {
  const owner = new AbortController()
  const work = taskBudget({
    model,
    power,
    signal: owner.signal,
    generate: async (_model, _messages, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
  })
  const pending = work.generate(messages, () => {})
  await assert.rejects(
    work.generate(messages, () => {}),
    /уже|не завершён/,
  )
  assert.equal(work.snapshot().calls, 1)
  owner.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.throws(work.check, { name: 'AbortError' })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const deadline = taskBudget({ model, power, deadline: now + 50, generate: () => assert.fail('stale') })
  now += 50
  assert.throws(deadline.check, BudgetError)
  await assert.rejects(
    deadline.generate(messages, () => {}),
    /время/,
  )
  assert.equal(deadline.snapshot().calls, 0)
})

test('a stale prepared action cannot publish and its source is only accessible to the host journal', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let writes = 0
  const events = []
  const task = await harness({
    data: { model, question: 'Сохрани файл' },
    files: {
      action: () => ({
        name: 'demo.py',
        source: 'print("before")',
        validate() {},
        commit() {
          writes++
        },
      }),
    },
    intent: { operation: 'edit', name: 'demo.py', run: false },
    messages,
    power,
    signal: signal(),
    deadline: now + 50,
    emit: (event) => events.push(event),
    generate: async (_model, _messages, _signal, emit, _limit, _meter, schema) => {
      emit(JSON.stringify(schema.properties.tool ? { tool: 'edit' } : { source: 'print("after")' }))
      return { finishReason: 'stop', usage: usage(7) }
    },
  })
  assert.deepEqual(task.publication, { name: 'demo.py', before: 'print("before")', after: 'print("after")' })
  assert.doesNotMatch(JSON.stringify(events), /before|after/)
  now += 50
  assert.throws(() => task.finish({}), BudgetError)
  assert.equal(writes, 0)
})

test('2048 and 8192 windows evict only oldest pairs while preserving immutable task input', async () => {
  for (const capacity of [2048, 8192]) {
    const old = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'a'.repeat(capacity * 3) },
    ]
    const recent = [
      { role: 'user', content: 'last' },
      { role: 'assistant', content: 'summary' },
    ]
    const full = [messages[0], ...old, ...recent, messages[1]]
    const result = await reserveContext(full, capacity, 300)
    assert.equal(result.omitted, 1)
    assert.deepEqual(result.messages, [messages[0], ...recent, messages[1]])
    assert.equal(full.length, 6)
    const source = 'x'.repeat(capacity * 3)
    await assert.rejects(
      reserveContext([messages[0], { role: 'user', content: source }], capacity, 300),
      /context/,
    )
    const short = await reserveContext(messages, capacity, capacity)
    assert.equal(short.input + short.limit, capacity)
    assert.deepEqual(short.messages, messages)
  }
})

test('a long reply preference preserves recent context on a small model', async () => {
  const recent = [
    { role: 'user', content: 'I chose green.' },
    { role: 'assistant', content: 'Noted.' },
  ]
  const prompt = [messages[0], ...recent, messages[1]]
  for (const requested of [2048, 4096]) {
    const result = await reserveContext(prompt, 2048, requested)
    assert.deepEqual(result.messages, prompt)
    assert.equal(result.omitted, 0)
    assert.equal(result.limit, 2048 - result.input)
  }
})

test('provider finish metadata drives length handling and a matching fragment of chat stays literal', async (t) => {
  const marker = '\n\n[Достигнут лимит ответа]'
  for (const llama of [false, true]) {
    for (const finishReason of ['stop', 'length']) {
      const mock = t.mock.method(globalThis, 'fetch', async (url, params) => {
        const path = new URL(url).pathname
        if (path === '/api/tags') return Response.json({ models: [{ name: 'local', size: 1 }] })
        if (path === '/api/show') return Response.json({})
        if (path === '/v1/models') return Response.json({ data: [{ id: 'local.gguf' }] })
        if (path === '/props') return Response.json({ default_generation_settings: { n_ctx: 2048 } })
        if (path === '/tokenize') return Response.json({ tokens: [1, 2, 3] })
        const body = JSON.parse(params.body)
        assert.deepEqual(body.messages, messages)
        if (!llama)
          return new Response(
            [
              { message: { content: marker } },
              { done: true, done_reason: finishReason, prompt_eval_count: 37, eval_count: 7 },
            ]
              .map((row) => JSON.stringify(row) + '\n')
              .join(''),
          )
        return new Response(
          [
            { choices: [{ delta: { content: marker } }] },
            { choices: [{ finish_reason: finishReason }] },
            { choices: [], usage: { prompt_tokens: 37, completion_tokens: 7 } },
          ]
            .map((row) => 'data: ' + JSON.stringify(row) + '\n\n')
            .join('') + 'data: [DONE]\n\n',
        )
      })
      try {
        const chunks = []
        const result = await streamChat(
          llama ? 'llama' : model,
          messages,
          signal(),
          (chunk) => chunks.push(chunk),
          1024,
        )
        assert.equal(result.finishReason, finishReason)
        assert.deepEqual(result.usage, usage(7))
        assert.deepEqual(chunks, [marker])
      } finally {
        mock.mock.restore()
      }
    }
  }
})

test('a textual limit notice never grants a continuation, and a model switch cannot start a second call', async () => {
  for (const kind of ['literal', 'switch']) {
    const work = taskBudget({
      model,
      power,
      generate: async (_model, _messages, _signal, emit) => {
        if (kind === 'switch') throw Error('model_changed')
        emit('{"source":"x = 1\\nabc')
        emit('\n\n[Достигнут лимит ответа]')
        return { finishReason: 'stop', usage: usage(30) }
      },
    })
    await assert.rejects(
      generateSource({ budget: work, request: 'request', name: 'a.py', power }),
      kind === 'switch' ? /model_changed/ : /корректный результат/,
    )
    assert.equal(work.snapshot().calls, 1)
  }
})

test('live budget replaces provisional context counts, honors power limits and rejects a provider overrun', async () => {
  const events = []
  const work = taskBudget({
    model,
    power: { mode: 'eco', limit: 64 },
    maxOutput: 65,
    emit: (event) => events.push(event),
    generate: async (_model, _messages, _signal, emit, allowed, meter) => {
      meter.context({ input: 10, output: 4, estimated: true })
      if (allowed === 64) return { finishReason: 'stop', usage: usage(64) }
      assert.equal(allowed, 1)
      return { finishReason: 'stop', usage: usage(2) }
    },
  })
  await work.generate(messages, () => {}, 256, undefined, 'route')
  assert.equal(events.find((event) => event.budget)?.budget.output, 4)
  assert.equal(events.at(-1).budget.estimated, false)
  assert.equal(work.snapshot().output, 64)
  await assert.rejects(
    work.generate(messages, () => {}),
    BudgetError,
  )
  assert.throws(work.check, BudgetError)
  assert.equal(work.snapshot().output, 66)
})

test('a provider cannot exceed the call or context ceiling even with task tokens remaining', async () => {
  for (const [limit, result] of [
    [64, { usage: usage(65) }],
    [32, { usage: usage(33) }],
    [32, { tokens: 33, usage: { input: 10, output: 33, estimated: true } }],
    [32, { energy: { mode: 'eco', tokens: 33, seconds: 1, samples: 1 } }],
  ]) {
    const work = taskBudget({
      model,
      power: { limit: 64 },
      generate: async (_, prompt, signal, emit, allowed, meter) => {
        assert.equal(allowed, 64)
        meter.context({ input: 10, output: 0, estimated: true, limit })
        return result
      },
    })
    await assert.rejects(
      work.generate(messages, () => {}, 256),
      BudgetError,
    )
    assert.equal(work.snapshot().output, limit + 1)
    assert.throws(work.check, BudgetError)
    await assert.rejects(
      work.generate(messages, () => {}),
      BudgetError,
    )
    assert.equal(work.snapshot().calls, 1)
  }
})

test('a stale progress reading never hides streamed bytes, even on failure, and estimates stay estimates', async () => {
  const work = taskBudget({
    model,
    generate: async (_, prompt, signal, emit, allowed, meter) => {
      meter.context({ input: 10, output: 0, estimated: true, limit: allowed })
      emit('я'.repeat(150))
      if (allowed === 64) throw Error('interrupted')
      return { finishReason: 'stop' }
    },
  })
  const result = await work.generate(messages, () => {}, 50)
  assert.deepEqual(result.usage, { input: 10, output: 100, estimated: true })
  await assert.rejects(
    work.generate(messages, () => {}, 64),
    /interrupted/,
  )
  assert.equal(work.snapshot().output, 200)
  assert.equal(work.snapshot().calls, 2)
})

test('a zero before the first byte cannot become a final exact charge', async () => {
  const work = taskBudget({
    model,
    generate: async (_, prompt, signal, emit, allowed, meter) => {
      meter.context({ ...usage(0), limit: allowed })
      emit('123456')
      return allowed === 64 ? { usage: usage(0), tokens: 0 } : { tokens: 5 }
    },
  })
  const first = await work.generate(messages, () => {}, 64)
  assert.deepEqual(first.usage, { ...usage(2), estimated: true })
  const next = await work.generate(messages, () => {}, 12)
  assert.deepEqual(next.usage, usage(5))
  assert.equal(work.snapshot().output, 7)
})

test('phase-specific admissions share a single private budget, lock and model identity', async () => {
  const probes = [],
    limits = []
  const reserve = () => {}
  const work = taskBudget({
    model,
    power: { limit: 64 },
    maxOutput: 15,
    maxCalls: 3,
    generate: async (_, prompt, signal, emit, allowed, meter) => {
      limits.push(allowed)
      assert.equal(meter.reserve, limits.length === 1 ? reserve : undefined)
      meter.bindModel(limits.length === 3 ? 'replacement' : 'first')
      return { usage: usage(5) }
    },
  })
  const phase = work.withAdmission(async (probe) => {
    assert.ok(Object.isFrozen(probe))
    probes.push(probe)
    return 7
  }, reserve)
  assert.ok(Object.isFrozen(phase))
  const pending = phase.generate(messages, () => {}, 128, undefined, 'route')
  assert.equal(work.snapshot().calls, 0)
  await assert.rejects(
    work.generate(messages, () => {}),
    /не завершён/,
  )
  await pending
  assert.equal(phase.snapshot().calls, 1)
  await work.generate(messages, () => {})
  const next = work.withAdmission(async (probe) => {
    probes.push(probe)
    return 5
  })
  await assert.rejects(
    next.generate(messages, () => {}, 128),
    /Модель была заменена/,
  )
  const shared = { max_calls: 3, max_output: 15, requested: 128, power_limit: 64 }
  assert.deepEqual(probes, [
    { ...shared, calls: 0, output: 0 },
    { ...shared, calls: 2, output: 10 },
  ])
  assert.deepEqual(limits, [7, 10, 5])
  assert.equal(phase.snapshot().calls, 3)
})

test('invalid or refused admissions cannot spend tokens, widen limits or leave the budget locked', async () => {
  const work = taskBudget({
    model,
    power,
    maxOutput: 10,
    generate: async () => ({ usage: usage(1) }),
  })
  for (const result of [0, -1, 0.1, '1', 11, undefined]) {
    const view = work.withAdmission(async () => result)
    await assert.rejects(
      view.generate(messages, () => {}),
      BudgetError,
    )
  }
  const denied = work.withAdmission(async () => {
    throw new BudgetError('denied')
  })
  await assert.rejects(
    denied.generate(messages, () => {}),
    /denied/,
  )
  assert.equal(work.snapshot().calls, 0)
  await work.generate(messages, () => {})
  assert.equal(work.snapshot().output, 1)
})

test('cancellation, expiry and changed limits invalidate an outstanding admission before generation', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const change of ['cancel', 'expire', 'limit']) {
    const owner = new AbortController()
    const profile = { limit: 64 }
    const work = taskBudget({
      model,
      power: profile,
      signal: owner.signal,
      deadline: now + 1000,
      generate: () => assert.fail('stale admission'),
    })
    const pending = work.withAdmission(async () => 10).generate(messages, () => {})
    if (change === 'cancel') owner.abort()
    if (change === 'expire') now += 1000
    if (change === 'limit') profile.limit = 5
    await assert.rejects(pending, change === 'cancel' ? { name: 'AbortError' } : BudgetError)
    assert.equal(work.snapshot().calls, 0)
  }
})

test('a replaced Ollama tag or legacy llama server cannot change models between files', async (t) => {
  for (const selected of [model, 'llama']) {
    let probe = 0,
      calls = 0
    const mock = t.mock.method(globalThis, 'fetch', async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/tags')
        return Response.json({ models: [{ name: 'local', size: 1, digest: 'digest-' + ++probe }] })
      if (path === '/api/show') return Response.json({})
      if (path === '/v1/models') return Response.json({ data: [{ id: 'local-' + ++probe + '.gguf' }] })
      if (path === '/props') return Response.json({ default_generation_settings: { n_ctx: 2048 } })
      if (path === '/tokenize') return Response.json({ tokens: [1, 2, 3] })
      calls++
      return new Response(
        path === '/api/chat'
          ? '{"message":{"content":"ok"},"done":true}\n'
          : 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )
    })
    try {
      const work = taskBudget({ model: selected, power, generate: streamChat })
      await work.generate(messages, () => {})
      await assert.rejects(
        work.generate(messages, () => {}),
        /Модель была заменена/,
      )
      assert.equal(calls, 1)
    } finally {
      mock.mock.restore()
    }
  }
})
