// The browser chooses the microphone rate. Average samples over each 1/16000 s
// interval and transfer one bounded PCM16 buffer, never a media container.
class VoiceRecorder extends AudioWorkletProcessor {
  constructor() {
    super()
    this.audio = new Int16Array(16000 * 90)
    this.length = this.phase = this.total = this.samples = this.peak = 0
    this.port.onmessage = () => this.finish()
  }
  finish() {
    if (!this.audio) return
    const clip = this.audio.slice(0, this.length)
    this.audio = null
    this.port.postMessage({ clip }, [clip.buffer])
  }
  process(inputs) {
    if (!this.audio) return false
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (const sample of channel) {
      this.total += sample
      this.samples++
      this.phase += 16000
      if (this.phase < sampleRate) continue
      this.phase -= sampleRate
      const value = Math.max(-1, Math.min(1, this.total / this.samples))
      this.total = this.samples = 0
      this.audio[this.length++] = Math.round(value * 32767)
      this.peak = Math.max(this.peak, Math.abs(value))
      if (this.length % 1600 === 0) {
        this.port.postMessage({ seconds: Math.floor(this.length / 16000), peak: this.peak })
        this.peak = 0
      }
      if (this.length === this.audio.length) {
        this.finish()
        return false
      }
    }
    return true
  }
}
registerProcessor('kepos-voice', VoiceRecorder)
