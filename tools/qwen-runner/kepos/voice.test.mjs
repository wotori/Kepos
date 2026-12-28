import { test } from 'node:test'
import assert from 'node:assert/strict'
import { wav, voiceLimit, relayVoice } from './voice.mjs'

test('dictation accepts only bounded PCM16 and supplies a mono 16 kHz WAV to the local decoder', () => {
  for (const invalid of [
    null,
    '',
    '!!!',
    Buffer.alloc(15998),
    Buffer.alloc(16001),
    Buffer.alloc(90 * 32000 + 2),
  ])
    assert.equal(wav(invalid?.toString('base64')), undefined)
  const sample = Buffer.alloc(32000, 42)
  const audio = wav(sample.toString('base64'))
  assert.equal(audio.readUInt32LE(4), audio.length - 8)
  assert.equal(audio.readUInt16LE(22), 1)
  assert.equal(audio.readUInt32LE(24), 16000)
  assert.equal(audio.readUInt16LE(34), 16)
  assert.equal(audio.readUInt32LE(40), sample.length)
  assert.deepEqual(audio.subarray(44), sample)
})

test('private voice adapter bounds JSON, forwards cancellation and returns only the transcript', async () => {
  assert.equal(relayVoice({ available: false }), undefined)
  const signal = new AbortController().signal
  let calls = 0
  const whisper = relayVoice({
    available: true,
    async recognize(pcm, received) {
      calls++
      assert.equal(received, signal)
      if (!pcm) return { status: 400 }
      return { status: 200, body: { text: 'Привет', pcm } }
    },
  })
  assert.deepEqual(await whisper('invalid', signal), { status: 400 })
  assert.deepEqual(await whisper('x'.repeat(voiceLimit + 1), signal), { status: 413 })
  assert.equal(calls, 0)
  assert.deepEqual(await whisper('{}', signal), { status: 400 })
  assert.deepEqual(await whisper('{"pcm":"example"}', signal), { status: 200, text: 'Привет' })
})
