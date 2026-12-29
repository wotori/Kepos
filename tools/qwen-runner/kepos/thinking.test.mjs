import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamChat } from '../local.mjs'
import { modelRuntime } from './runtime.mjs'
import { agentSettings, defaultAgent, maxThinkingChars } from './strategy-settings.mjs'

// Captured wire formats with synthetic payloads. No running model is needed.
function adapter(t) {
  const bodies = []
  const run = async ({
    llama = false,
    support = true,
    requested = true,
    exhausted = false,
    tokens = 2048,
    messages = [],
    schema,
    stream,
  } = {}) => {
    const context = [],
      answer = [],
      thinking = []
    const mock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const path = new URL(url).pathname
      if (path === '/api/tags') return Response.json({ models: [{ name: 'local', size: 1 }] })
      if (path === '/api/show') return Response.json({ capabilities: support ? ['thinking'] : [] })
      if (path === '/v1/models') return Response.json({ data: [{ id: 'local.gguf' }] })
      if (path === '/props') return Response.json({ default_generation_settings: { n_ctx: 8192 } })
      if (path === '/tokenize') return Response.json({ tokens: [42] })
      bodies.push(JSON.parse(opts.body))
      if (stream !== undefined) return new Response(stream)
      if (path === '/api/chat')
        return new Response(
          [
            { message: { thinking: 'Проверка' } },
            { message: { thinking: '…', content: exhausted ? '' : 'Готово' } },
            { done: true, done_reason: exhausted ? 'length' : 'stop', eval_count: 7, prompt_eval_count: 125 },
          ]
            .map((e) => JSON.stringify(e) + '\n')
            .join(''),
        )
      assert.equal(path, '/v1/chat/completions')
      return new Response(
        [
          { delta: { reasoning_content: 'Проверка' } },
          { delta: { reasoning_content: '…', content: 'Готово' } },
          { delta: {}, finish_reason: 'stop' },
        ]
          .map((choice) => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n')
          .join('') + 'data: [DONE]\n\n',
      )
    })
    try {
      await streamChat(
        llama ? 'llama' : 'ollama:local',
        messages,
        new AbortController().signal,
        (chunk) => answer.push(chunk),
        tokens,
        {
          power: { mode: 'standard' },
          report() {},
          context: (point) => context.push(point),
          thinking: requested ? (chunk) => thinking.push(chunk) : undefined,
        },
        schema,
      )
      assert.deepEqual(answer, ['Готово'])
      return { body: bodies.at(-1), thinking, context }
    } finally {
      mock.mock.restore()
    }
  }
  return run
}

test('default providers consume the last record at EOF but require an explicit stop', async (t) => {
  const run = adapter(t)
  await run({ stream: '{"message":{"content":"Готово"},"done":true}' })
  const text = 'data: {"choices":[{"delta":{"content":"Готово"}}]}\n'
  await run({ llama: true, stream: text + 'data: [DONE]' })
  const stop = 'data: {"choices":[{"finish_reason":"stop"}]}\n'
  await run({ llama: true, stream: text + stop + text + 'data: {"usage":{"completion_tokens":9}}' })
  await assert.rejects(run({ llama: true, stream: text }), { message: 'interrupted' })
  await assert.rejects(run({ stream: '{"message":{"content":"Готово"}}' }), { message: 'interrupted' })
  await assert.rejects(run({ stream: '{"private_record":' }), { message: 'generation' })
})

test('Ollama and llama.cpp keep public reasoning deltas separate even in a mixed chunk', async (t) => {
  const run = adapter(t)
  const ollama = await run()
  assert.equal(ollama.body.think, true)
  assert.deepEqual(ollama.thinking, ['Проверка', '…'])
  const llama = await run({ llama: true })
  assert.equal(llama.body.chat_template_kwargs.enable_thinking, true)
  assert.equal(llama.body.reasoning_format, 'deepseek')
  assert.deepEqual(llama.thinking, ollama.thinking)
  await assert.rejects(run({ exhausted: true }), /thinking_only/)
})

test('instant replies keep the full answer budget without requesting reasoning', async (t) => {
  const run = adapter(t)
  for (const tokens of [2048, 4096]) {
    const ollama = await run({ requested: false, tokens })
    assert.equal(ollama.body.think, false)
    assert.equal(ollama.body.options.num_predict, tokens)
    assert.deepEqual(ollama.thinking, [])
    const llama = await run({ llama: true, requested: false, tokens })
    assert.equal(llama.body.chat_template_kwargs.enable_thinking, false)
    assert.equal(llama.body.max_tokens, tokens)
    assert.deepEqual(llama.thinking, [])
  }
})

test('unsupported models, short answers and structured generation never opt into thinking', async (t) => {
  const run = adapter(t)
  const plain = await run({ support: false })
  assert.ok(!('think' in plain.body))
  assert.deepEqual(plain.thinking, [])
  for (const options of [{ tokens: 256 }, { schema: { type: 'object' } }]) {
    const result = await run(options)
    assert.equal(result.body.think, false)
    assert.deepEqual(result.thinking, [])
  }
})

test('owner traces are bounded and stay out of history, temporary chats and constrained modes', async () => {
  const old = { strategy: 'chat', maxRepairs: 3, checkSeconds: 5 }
  assert.deepEqual(agentSettings(old), { ...old, thinking: true })
  const saved = []
  const runtime = modelRuntime({
    files: {},
    chats: {
      begin: () => ({
        messages: [],
        finish(text) {
          saved.push(text)
          return { id: 'a', turn: 't' }
        },
      }),
    },
    generate: async (model, messages, signal, emit, limit, meter) => {
      meter.thinking?.('x'.repeat(maxThinkingChars - 1))
      meter.thinking?.('yz')
      meter.thinking?.('ignored')
      emit('ok')
    },
  })
  const send = async (data, route = '/send') => {
    const events = []
    await runtime.foreground(
      route,
      { question: 'Привет', model: 'llama', ...data },
      new AbortController().signal,
      () => (event) => events.push(event),
    )
    return events.filter((e) => 'thinking' in e)
  }
  const chat = { ...defaultAgent, strategy: 'chat' }
  const chunks = await send({ agent: chat })
  assert.equal(chunks.length, 2)
  assert.deepEqual(chunks[1], { thinking: 'y', truncated: true })
  assert.deepEqual(await send({ agent: chat, power: 'eco' }), [])
  assert.deepEqual(await send({ agent: old }), [])
  assert.deepEqual(await send({ turns: [] }, '/temporary'), [])
  assert.deepEqual(saved, ['ok', 'ok', 'ok'])
})

test('current request meter uses provider counters when available and labels estimates otherwise', async (t) => {
  const run = adapter(t)
  const { context } = await run()
  assert.equal(context[0].estimated, true)
  assert.deepEqual(context.at(-1), {
    capacity: 8192,
    input: 125,
    output: 7,
    limit: 2048,
    omitted: 0,
    estimated: false,
  })
  const llama = await run({ llama: true })
  assert.equal(llama.context.at(-1).estimated, true)
  assert.ok(llama.context.at(-1).output > 0)
  assert.doesNotMatch(JSON.stringify(llama.context), /Проверка|Готово/)
})

test('structured drafts reserve space by omitting old pairs without mutating history or clipping the task', async (t) => {
  const run = adapter(t)
  const schema = { properties: { source: { type: 'string' } } }
  const messages = [
    { role: 'system', content: 'policy' },
    { role: 'user', content: 'old' },
    { role: 'assistant', content: 'x'.repeat(24000) },
    { role: 'user', content: 'current task' },
  ]
  const { body, context } = await run({ messages, schema })
  assert.equal(messages.length, 4)
  assert.deepEqual(body.messages, [messages[0], messages.at(-1)])
  assert.equal(context.at(-1).omitted, 1)
  await assert.rejects(
    run({ messages: [messages[0], { role: 'user', content: 'x'.repeat(25000) }], schema }),
    /context/,
  )
})
