import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

function recorder(sampleRate: number) {
  const clips: Int16Array[] = []
  class Processor {
    port = {
      onmessage: () => {},
      postMessage: (data: { clip?: Int16Array }) => {
        if (data.clip) clips.push(data.clip)
      },
    }
  }
  type Recorder = Processor & { process: (buffers: Float32Array[][]) => boolean }
  let instance!: Recorder
  runInNewContext(readFileSync(new URL('../src/owner/voice-worklet.js', import.meta.url), 'utf8'), {
    sampleRate,
    AudioWorkletProcessor: Processor,
    registerProcessor(name: string, ctor: new () => Recorder) {
      assert.equal(name, 'kepos-voice')
      instance = new ctor()
    },
  })
  return { clips, instance }
}

test('voice preserves elapsed time across microphone rates and audio blocks, flushing once', () => {
  for (const rate of [44100, 48000]) {
    const { clips, instance } = recorder(rate)
    for (let i = 0; i < rate; i += 128)
      instance.process([[new Float32Array(Math.min(128, rate - i)).fill(0.5)]])
    assert.equal(clips.length, 0)
    instance.port.onmessage()
    instance.port.onmessage()
    assert.equal(clips.length, 1)
    assert.equal(clips[0].length, 16000)
    assert.ok(clips[0].every((s) => s === 16384))
    assert.equal(instance.process([]), false)
  }
})
test('voice caps the clip at 90 seconds even if the UI is delayed', () => {
  const { clips, instance } = recorder(16000)
  assert.equal(instance.process([[new Float32Array(16000 * 91)]]), false)
  assert.equal(clips.length, 1)
  assert.equal(clips[0].length, 16000 * 90)
})
