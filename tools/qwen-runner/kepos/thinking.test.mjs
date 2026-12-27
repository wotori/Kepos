import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamChat } from '../local.mjs'
import { modelRuntime } from './runtime.mjs'
import { agentSettings, defaultAgent, maxThinkingChars } from './strategy-settings.mjs'

// Captured wire formats with synthetic payloads. No running model is needed.
function adapter(t) {
  const bodies = []
  const run = async ({ llama = false, support = true, exhausted = false, tokens = 2048, schema } = {}) => {
    const answer = [],
      thinking = []
    const mock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const path = new URL(url).pathname
      if (path === '/api/tags') return Response.json({ models: [{ name: 'local', size: 1 }] })
      if (path === '/api/show') return Response.json({ capabilities: support ? ['thinking'] : [] })
      if (path === '/v1/models') return Response.json({ data: [{ id: 'local.gguf' }] })
      if (path === '/props') return Response.json({ default_generation_settings: { n_ctx: 8192 } })
      if (path === '/tokenize') return Response.json({ tokens: [42] })
      bodies.push(JSON.parse(opts.body))
      if (path === '/api/chat')
        return new Response(
          [
            { message: { thinking: 'Проверка' } },
            { message: { thinking: '…', content: exhausted ? '' : 'Готово' } },
            { done: true, done_reason: exhausted ? 'length' : 'stop', eval_count: 7 },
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
        [],
        new AbortController().signal,
        (chunk) => answer.push(chunk),
        tokens,
        { power: { mode: 'standard' }, report() {}, thinking: (chunk) => thinking.push(chunk) },
        schema,
      )
      assert.deepEqual(answer, ['Готово'])
      return { body: bodies.at(-1), thinking }
    } finally {
      mock.mock.restore()
    }
  }
  return run
}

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
  const chunks = await send({ agent: defaultAgent })
  assert.equal(chunks.length, 2)
  assert.deepEqual(chunks[1], { thinking: 'y', truncated: true })
  assert.deepEqual(await send({ agent: defaultAgent, power: 'eco' }), [])
  assert.deepEqual(await send({ agent: old }), [])
  assert.deepEqual(await send({ turns: [] }, '/temporary'), [])
  assert.deepEqual(saved, ['ok', 'ok', 'ok'])
})
