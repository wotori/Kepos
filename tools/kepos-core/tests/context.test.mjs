// Compare the JS reference with the release Rust process. Only the provider
// endpoints are mocked. No chat database or installed model is needed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimatePrompt, reserveContext } from '../../qwen-runner/kepos/context-meter.mjs'
import { reserveNative } from '../../qwen-runner/kepos/core-context.mjs'
import { recallWindow } from '../../qwen-runner/kepos/core-recall.mjs'
import { checkCore, CoreTransportError, withCore } from '../../qwen-runner/kepos/core-transport.mjs'
import { streamChat } from '../../qwen-runner/local.mjs'

const system = { role: 'system', content: 'Сохрани формат.' }
const task = { role: 'user', content: 'Текущая задача 🌱' }
const pair = (text) => [
  { role: 'user', content: 'Вопрос' },
  { role: 'assistant', content: text },
]
const recent = pair('Недавний ответ')
const large = pair('private-old-' + 'x'.repeat(24000))
const short = [system, task]
const withHistory = [system, ...recent, task]

test('the release peer advertises current operations and cannot switch a context session to editing', async () => {
  await checkCore()
  await assert.rejects(
    withCore(undefined, async (request) => {
      const tree = { forks: [], turns: [], branch: 0 }
      assert.deepEqual(await request({ type: 'lineage', tree }), {
        type: 'selected',
        path: [],
        start: 0,
        quotes: [false],
      })
      await request({ type: 'start', source: 'draft', at: 1, max_repairs: 1 })
    }),
    CoreTransportError,
  )
})

async function parity(messages, capacity, requested, count) {
  const original = structuredClone(messages)
  const expected = await reserveContext(messages, capacity, requested, count)
  assert.deepEqual(messages, original)
  const actual = await reserveNative(messages, capacity, requested, count)
  assert.deepEqual(messages, original)
  assert.deepEqual(actual, expected)
  return actual
}

test('default estimation preserves Unicode, system text and the last request', async () => {
  const result = await parity(short, 2048, 320)
  assert.equal(result.input, estimatePrompt(short))
  assert.equal(result.omitted, 0)
  assert.equal(result.limit, 320)
})

test('a large requested output reserves only half an odd window, rounded down', async () => {
  const fit = await parity(withHistory, 1025, 4096, () => 513)
  assert.equal(fit.omitted, 0)
  assert.equal(fit.limit, 512)
  const over = await parity(withHistory, 1025, 4096, (rows) => (rows.length === 4 ? 514 : 200))
  assert.equal(over.omitted, 1)
  assert.equal(over.limit, 825)
  assert.deepEqual(over.messages, short)
})

test('evict whole old pairs until the remaining history fits', async () => {
  const messages = [system, ...large, ...large, ...recent, task]
  const result = await parity(messages, 8192, 2048)
  assert.equal(result.omitted, 2)
  assert.deepEqual(result.messages, withHistory)
})

test('images count towards the window without sending their bytes through the core protocol', async () => {
  const image = { ...task, images: ['A'.repeat(320 * 1024)] }
  const result = await parity([system, image, recent[1], image], 1800, 256)
  assert.deepEqual(result.messages, [system, image])
  assert.equal(result.input, estimatePrompt(short) + 1024)
  assert.equal(result.omitted, 1)
})

test('unpaired roles block eviction even if a later pair looks removable', async () => {
  const tool = { role: 'tool', content: 'Состояние файла' }
  for (const messages of [
    [system, tool, ...recent, task],
    [system, task, tool, task],
    [system, ...recent],
  ]) {
    const result = await parity(messages, 1024, 512, () => 850)
    assert.equal(result.omitted, 0)
    assert.equal(result.limit, 174)
  }
})

test('never clip the final task to make room for the minimum useful output', async () => {
  for (const requested of [96, 512]) {
    const minimum = Math.min(requested, 160)
    const fit = await parity(short, 2048, requested, () => 2048 - minimum)
    assert.equal(fit.limit, minimum)
    for (const reserve of [reserveContext, reserveNative]) {
      await assert.rejects(
        reserve(short, 2048, requested, () => 2048 - minimum + 1),
        { message: 'context' },
      )
      await assert.rejects(
        reserve([system, large[0], large[1], { ...task, content: 'x'.repeat(7000) }], 2048, requested),
        { message: 'context' },
      )
    }
  }
})

test('asynchronous counting is repeated after each removal and counter errors propagate', async () => {
  const messages = [system, ...large, ...recent, task]
  for (const reserve of [reserveContext, reserveNative]) {
    const lengths = []
    const result = await reserve(messages, 1024, 300, async (rows) => {
      lengths.push(rows.length)
      return rows.length * 200
    })
    assert.deepEqual(lengths, [6, 4, 2])
    assert.deepEqual(result, { messages: short, input: 400, limit: 300, omitted: 2 })
    const failure = Error('tokenizer unavailable')
    await assert.rejects(
      reserve(withHistory, 1024, 300, async (rows) => {
        if (rows.length === 2) throw failure
        return 900
      }),
      (error) => error === failure,
    )
    assert.deepEqual(messages, [system, ...large, ...recent, task])
  }
})

test('cancellation before or during counting stops before the next inference step', async () => {
  await assert.rejects(reserveNative(short, 2048, 256, assert.fail, AbortSignal.abort()), {
    name: 'AbortError',
  })
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(
    reserveNative(
      withHistory,
      2048,
      512,
      async () => {
        calls++
        controller.abort()
        return 1900
      },
      controller.signal,
    ),
    { name: 'AbortError' },
  )
  assert.equal(calls, 1)
})

for (const model of ['ollama:local', 'llama']) {
  test(model + ' sends the native window and reports provider usage separately', async (t) => {
    const llama = model === 'llama'
    const capacity = llama ? 2048 : 8192
    const latest = llama ? task : { ...task, images: ['aW1hZ2U='] }
    const messages = [system, ...large, ...recent, latest]
    const kept = [system, ...recent, latest]
    const input = llama ? 90 + kept.length * 16 + 80 : estimatePrompt(kept)
    const limit = capacity - input
    const context = [],
      tokenized = [],
      sent = [],
      output = []
    const text = '{"source":"готово"}'
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const path = new URL(url).pathname
      if (path === '/api/tags') return Response.json({ models: [{ name: 'local', size: 1 }] })
      if (path === '/api/show') return Response.json({ capabilities: ['vision'] })
      if (path === '/v1/models') return Response.json({ data: [{ id: 'local.gguf' }] })
      if (path === '/props') return Response.json({ default_generation_settings: { n_ctx: capacity } })
      if (path === '/tokenize') {
        const { content } = JSON.parse(opts.body)
        tokenized.push(content)
        return Response.json({ tokens: Array(content.includes('private-old-') ? 1900 : 90).fill(1) })
      }
      assert.equal(path, llama ? '/v1/chat/completions' : '/api/chat')
      sent.push(JSON.parse(opts.body))
      if (!llama)
        return new Response(
          JSON.stringify({
            message: { content: text },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 111,
            eval_count: 7,
          }) + '\n',
        )
      const result = {
        choices: [{ delta: { content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 111, completion_tokens: 7 },
      }
      return new Response('data: ' + JSON.stringify(result) + '\n\ndata: [DONE]\n\n')
    })
    const schema = { type: 'object', properties: { source: { type: 'string' } } }
    const meter = { power: { mode: 'standard' }, report() {}, context: (point) => context.push(point) }
    const signal = new AbortController().signal
    const native = t.mock.fn(reserveNative)
    await streamChat(model, messages, signal, (value) => output.push(value), capacity, meter, schema, native)
    assert.equal(native.mock.callCount(), 1)
    assert.equal(native.mock.calls[0].arguments[4], signal)
    assert.deepEqual(output, [text])
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].messages, kept)
    assert.equal(llama ? sent[0].max_tokens : sent[0].options.num_predict, limit)
    assert.deepEqual(llama ? sent[0].response_format.json_schema.schema : sent[0].format, schema)
    const serialize = (rows) => rows.map((row) => row.content).join('\n')
    assert.deepEqual(tokenized, llama ? [serialize(messages), serialize(kept)] : [])
    assert.deepEqual(context[0], { capacity, input, output: 0, limit, omitted: 1, estimated: true })
    assert.deepEqual(context.at(-1), { capacity, input: 111, output: 7, limit, omitted: 1, estimated: false })
    assert.deepEqual(messages, [system, ...large, ...recent, latest])

    // Reuse the same provider with a plain chat and enough room for an
    // extract. Only token counting may run again, never inference.
    const older = { question: 'Откуда берётся прилив?', answer: large[1].content }
    const plain = [system, { role: 'user', content: older.question }, large[1], ...recent, task]
    const select = recallWindow([older, { question: recent[0].content }], task.content, 0)
    const before = tokenized.length
    context.length = 0
    await streamChat(model, plain, signal, () => {}, 256, meter, undefined, select)
    assert.equal(sent.length, 2)
    const selected = sent[1].messages
    assert.equal(selected.length, 4)
    assert.ok(selected[1].content.includes(older.question))
    assert.equal(selected[1].role, 'user')
    assert.deepEqual(selected.slice(2), [recent[1], task])
    assert.equal(llama ? sent[1].max_tokens : sent[1].options.num_predict, 256)
    assert.equal(tokenized.length - before, llama ? 3 : 0)
    if (llama) assert.equal(tokenized.at(-1), serialize(selected))
    assert.equal(context.at(-1).recalled, 1)
    assert.equal(context[0].omitted, 1)
    assert.equal(context[0].input, llama ? input : estimatePrompt(selected))
  })
}
