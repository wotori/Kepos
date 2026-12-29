// Real release binary and local provider adapters. All provider endpoints
// are synthetic, including discovery, model capabilities and token counts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { streamChat } from '../../qwen-runner/local.mjs'
import { reserveNative } from '../../qwen-runner/kepos/core-context.mjs'
import { nativeProvider } from '../../qwen-runner/kepos/core-provider.mjs'
import { terminalBridge } from '../../qwen-runner/kepos/terminal.mjs'

const prompt = [
  { role: 'system', content: 'Отвечай кратко.' },
  { role: 'user', content: 'Текущий вопрос' },
]
const schema = { type: 'object', properties: { source: { type: 'string' } }, required: ['source'] }
const usage = { input: 135, output: 9, estimated: false }

function provider(t, id) {
  const llama = id === 'llama'
  const bodies = []
  const replies = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const path = new URL(url).pathname
    if (path === '/api/tags') return Response.json({ models: [{ name: 'local', size: 1, digest: 'abc' }] })
    if (path === '/api/show') return Response.json({ capabilities: ['thinking', 'vision'] })
    if (path === '/v1/models') return Response.json({ data: [{ id: 'local.gguf' }] })
    if (path === '/props') return Response.json({ default_generation_settings: { n_ctx: 4096 } })
    if (path === '/tokenize') {
      const { content } = JSON.parse(opts.body)
      return Response.json({ tokens: Array(content.includes('private-old') ? 4096 : 21).fill(1) })
    }
    assert.equal(path, llama ? '/v1/chat/completions' : '/api/chat')
    assert.equal(opts.redirect, 'error')
    bodies.push(JSON.parse(opts.body))
    assert.ok(replies.length, 'unexpected additional inference')
    return new Response(replies.shift())
  })
  const line = (record) => (llama ? 'data: ' : '') + JSON.stringify(record) + (llama ? '\r\n\r\n' : '\r\n')
  const delta = (content, thinking) =>
    line(
      llama
        ? { choices: [{ delta: { reasoning_content: thinking, content } }] }
        : { message: { thinking, content } },
    )
  const end = (reason) =>
    llama
      ? (reason ? line({ choices: [{ delta: {}, finish_reason: reason }] }) : '') +
        line({ choices: [], usage: { prompt_tokens: 135, completion_tokens: 9 } }) +
        'data: [DONE]\r\n\r\n'
      : line({ done: true, done_reason: reason, prompt_eval_count: 135, eval_count: 9 })
  return { llama, bodies, replies, delta, end }
}

function splitBytes(text) {
  // Deliberately split every UTF-8 character, CRLF and SSE delimiter.
  return new ReadableStream({
    start(controller) {
      for (const byte of Buffer.from(text)) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })
}

function meter(preview, context = []) {
  return {
    power: { mode: 'standard', threads: 2 },
    report() {},
    thinking: (part) => preview.push(part),
    context: (point) => context.push(point),
  }
}

function shortReply(id, signal, emit) {
  return streamChat(id, prompt, signal, emit, 256, undefined, undefined, reserveNative, nativeProvider)
}

for (const id of ['ollama:local', 'llama']) {
  test(id + ' keeps the JS request, limits, schema, preview and final usage in native mode', async (t) => {
    const { llama, bodies, replies, delta, end } = provider(t, id)
    const latest = llama ? prompt[1] : { ...prompt[1], images: ['aW1hZ2U='] }
    const messages = [
      prompt[0],
      { role: 'user', content: 'private-old' },
      { role: 'assistant', content: 'x'.repeat(27000) },
      latest,
    ]
    for (const format of [undefined, schema]) {
      const parts = format ? ['{"source":"', 'Ёж 🌱"}'] : ['Зелёный ', 'росток 🌱']
      const response =
        delta(undefined, 'private-1') + delta(parts[0], 'private-2') + delta(parts[1]) + end('length')
      async function run(native) {
        const answer = [],
          preview = [],
          context = []
        replies.push(native ? splitBytes(response) : response)
        const result = await streamChat(
          id,
          messages,
          t.signal,
          (part) => answer.push(part),
          9000,
          meter(preview, context),
          format,
          ...(native ? [reserveNative, nativeProvider] : []),
        )
        assert.deepEqual(answer, parts)
        assert.deepEqual(preview, format ? [] : ['private-1', 'private-2'])
        assert.equal(result.finishReason, 'length')
        assert.deepEqual(result.usage, usage)
        assert.equal(result.tokens, 9)
        assert.equal(result.energy.tokens, 9)
        assert.equal(context.at(-1).estimated, false)
        assert.equal(context.at(-1).input, 135)
        assert.equal(context.at(-1).output, 9)
        assert.doesNotMatch(JSON.stringify(context), /private-/)
        return { body: bodies.at(-1), initial: context[0], last: context.at(-1) }
      }
      const js = await run(false)
      const native = await run(true)
      assert.deepEqual(native, js)
      const { body, initial } = native
      assert.deepEqual(body.messages, [prompt[0], latest])
      assert.equal(initial.omitted, 1)
      assert.equal(llama ? body.max_tokens : body.options.num_predict, initial.capacity - initial.input)
      assert.equal(llama ? body.chat_template_kwargs.enable_thinking : body.think, !format)
      assert.deepEqual(llama ? body.response_format?.json_schema.schema : body.format, format)
      if (!llama) assert.equal(body.options.num_thread, 2)
    }
    assert.equal(bodies.length, 4)
  })

  test(id + ' accepts a final frame without LF and suppresses unrequested preview text', async (t) => {
    const { bodies, replies, delta, end } = provider(t, id)
    replies.push(splitBytes(delta('Ответ 🌸', 'private-preview') + end().trimEnd()))
    const answer = []
    const result = await shortReply(id, t.signal, (s) => answer.push(s))
    assert.deepEqual(answer, ['Ответ 🌸'])
    assert.deepEqual(result.usage, usage)
    assert.equal(result.finishReason, 'stop')
    assert.equal(bodies.length, 1)
  })

  test(
    id + ' accounts for hidden UTF-8 bytes across multiple IPC frames without provider usage',
    async (t) => {
      const { llama, replies, delta } = provider(t, id)
      const hidden = 'я🌱'.repeat(6500)
      const text = 'Апрель'
      replies.push(delta(text, hidden) + (llama ? 'data: [DONE]\n\n' : '{"done":true}\n'))
      const chunks = []
      const result = await shortReply(id, t.signal, (chunk) => chunks.push(chunk))
      assert.deepEqual(chunks, [text])
      assert.equal(result.usage.estimated, true)
      assert.equal(result.usage.output, Math.ceil(Buffer.byteLength(hidden + text) / 3))
    },
  )

  test(id + ' rejects malformed UTF-8 and cancels an oversized record before EOF', async (t) => {
    const { replies, delta } = provider(t, id)
    const run = () => shortReply(id, t.signal, assert.fail)
    replies.push(Uint8Array.of(0xd0))
    await assert.rejects(run(), { message: 'generation' })
    const cancel = t.mock.fn()
    replies.push(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(delta('x'.repeat(192 * 1024))))
        },
        cancel,
      }),
    )
    await assert.rejects(run(), { message: 'stream_limit' })
    assert.equal(cancel.mock.callCount(), 1)
  })

  test(id + ' reports requested preview without an answer as thinking_only', async (t) => {
    const { replies, delta, end } = provider(t, id)
    replies.push(delta('', 'private-preview') + end('length'))
    const preview = []
    await assert.rejects(
      streamChat(
        id,
        prompt,
        t.signal,
        assert.fail,
        2048,
        meter(preview),
        undefined,
        reserveNative,
        nativeProvider,
      ),
      { message: 'thinking_only' },
    )
    assert.deepEqual(preview, ['private-preview'])
  })

  test(
    id + ' fails closed on truncated and malformed streams without retrying',
    { timeout: 10000 },
    async (t) => {
      const { llama, bodies, replies, delta } = provider(t, id)
      const run = () => shortReply(id, t.signal, () => {})
      replies.push(delta('partial'))
      await assert.rejects(run(), { message: 'interrupted' })
      replies.push(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error('private-provider-reset'))
          },
        }),
      )
      await assert.rejects(run(), { message: 'interrupted' })
      const cancel = t.mock.fn()
      replies.push(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              Buffer.from((llama ? 'data: ' : '') + '{"private-provider-error":bad}\r\n\r\n'),
            )
          },
          cancel,
        }),
      )
      await assert.rejects(run(), (error) => {
        assert.equal(error.message, 'generation')
        assert.doesNotMatch(error.stack, /private-provider-error/)
        return true
      })
      assert.equal(cancel.mock.callCount(), 1)
      assert.equal(bodies.length, 3)
    },
  )

  test(
    id + ' streams before EOF and releases an unfinished response on abort',
    { timeout: 10000 },
    async (t) => {
      const { bodies, replies, delta } = provider(t, id)
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, t.signal])
      const chunks = []
      const cancel = t.mock.fn()
      let pipe
      replies.push(
        new ReadableStream({
          start(stream) {
            pipe = stream
            pipe.enqueue(Buffer.from(delta('Сначала ')))
          },
          cancel,
        }),
      )
      const emit = (part) => {
        chunks.push(part)
        if (chunks.length === 1) pipe.enqueue(Buffer.from(delta('затем')))
        else controller.abort()
      }
      await assert.rejects(shortReply(id, signal, emit), { name: 'AbortError' })
      assert.deepEqual(chunks, ['Сначала ', 'затем'])
      assert.equal(cancel.mock.callCount(), 1)
      assert.equal(bodies.length, 1)
    },
  )
}

test('a Rust terminal request reaches the native provider once and stores only the answer', async (t) => {
  const { bodies, replies, delta, end } = provider(t, 'llama')
  replies.push(delta('Готово', 'private-preview') + end().trimEnd())
  const dir = mkdtempSync(join(tmpdir(), 'kepos-provider-'))
  const generate = t.mock.fn(streamChat)
  const bridge = terminalBridge(dir, { rust: true, generate })
  t.after(() => {
    bridge.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const events = []
  const input = { model: 'llama', question: 'Уточни?', replyThinking: true, replyLength: 'detailed' }
  await bridge.request('/send', input, t.signal, (event) => events.push(event))
  assert.equal(generate.mock.callCount(), 1)
  assert.equal(generate.mock.calls[0].arguments[8], nativeProvider)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].chat_template_kwargs.enable_thinking, true)
  const view = await bridge.request('/read', { id: events.at(-1).id })
  assert.equal(view.turns[0].answer, 'Готово')
  assert.doesNotMatch(JSON.stringify({ events, view }), /private-preview/)
})
