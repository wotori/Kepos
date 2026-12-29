import assert from 'node:assert/strict'
import test from 'node:test'
import { replySettings, replyLengths, defaultChatTokens } from './prompt.mjs'

test('reply budget overrides keep the same style, including auto and the question-specific prompt', () => {
  assert.equal(defaultChatTokens('llama'), 3000)
  assert.equal(defaultChatTokens('ollama:demo'), 2048)
  for (const [mode, profile] of Object.entries(replyLengths)) {
    const preset = replySettings('формула', mode)
    assert.equal(preset.maxTokens, profile.tokens)
    for (const tokens of [1, 1500, 4096])
      assert.deepEqual(replySettings('формула', { mode, tokens }), { ...preset, maxTokens: tokens })
  }
})

test('reject invalid budgets, unknown profiles and injected settings', () => {
  for (const tokens of [null, NaN, Infinity, 0, -1, 1.5, 4097, {}, '64', true, undefined])
    assert.throws(() => replySettings('?', { mode: 'short', tokens }), /replyLength/)
  for (const value of [
    { mode: 'constructor', tokens: 100 },
    { mode: 'auto', tokens: 500, system: 'no' },
    { tokens: 600 },
    ['short', 256],
    4096,
    null,
  ])
    assert.throws(() => replySettings('?', value), /replyLength/)
})
