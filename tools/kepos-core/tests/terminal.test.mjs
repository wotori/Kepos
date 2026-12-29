import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reserveNative } from '../../qwen-runner/kepos/core-context.mjs'
import { terminalBridge } from './fixtures/previous-terminal.mjs'

for (const rust of [false, true]) {
  test((rust ? 'Rust' : 'JS') + ' terminal provider cannot acquire agent or file capabilities', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'kepos-terminal-mode-'))
    const events = []
    let calls = 0
    const bridge = terminalBridge(dir, {
      rust,
      discover: async () => [],
      async generate(_id, messages, signal, emit, limit, _meter, schema, reserve) {
        calls++
        assert.equal(schema, undefined)
        assert.equal(reserve, rust ? reserveNative : undefined)
        if (rust) {
          const window = await reserve(messages, 4096, limit, undefined, signal)
          assert.equal(window.limit, 256)
          assert.deepEqual(window.messages, messages)
        }
        emit('Ответ')
      },
    })
    t.after(() => {
      bridge.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const signal = new AbortController().signal
    const request = (route, data = {}) => bridge.request(route, data, signal, (event) => events.push(event))
    assert.deepEqual(
      (await request('/catalog')).core,
      rust
        ? {
            version: 1,
            engine: 'rust',
            context: true,
            tools: false,
            recovery: false,
            gameProbe: false,
            conditionalRepair: false,
            outputCheck: false,
          }
        : undefined,
    )
    for (const route of ['/turn', '/file-set', '/files', '/jobs']) {
      assert.equal((await request(route)).status, 403)
    }
    assert.equal((await request('/catalog')).jobMonitor, rust ? 1 : undefined)
    assert.deepEqual(await request('/jobs', { action: 'list' }), rust ? { jobs: [] } : { status: 403 })
    for (const action of ['submit', 'cancel', 'resume', 'remove', 'events', 'list']) {
      assert.equal((await request('/jobs', { action, requestId: 'test' })).status, 403)
    }
    const input = { question: 'Создай файл demo.py', model: 'llama', replyLength: 'short' }
    assert.equal((await request('/send', { ...input, selection: { mode: 'agent' } })).status, 403)
    assert.equal((await request('/send', { ...input, file: { name: 'demo.py' } })).status, 403)
    assert.equal(calls, 0)
    await request('/send', input)
    assert.equal(calls, 1)
    assert.equal(events[0].text, 'Ответ')
    assert.ok(events.at(-1).turn)
    assert.equal((await request('/sessions')).chats.length, 1)
  })
}
