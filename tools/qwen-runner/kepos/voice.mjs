// Optional offline dictation. Audio travels through pipes only.
import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, delimiter } from 'node:path'

const samples = 16000
export const voiceLimit = (90 * samples * 2 * 4) / 3 + 64
export function wav(pcm) {
  if (typeof pcm !== 'string' || pcm.length > voiceLimit || /[^A-Za-z0-9+/=]/.test(pcm)) return
  const audio = Buffer.from(pcm, 'base64')
  if (
    audio.length < samples ||
    audio.length > 180 * samples ||
    audio.length % 2 ||
    audio.toString('base64') !== pcm
  )
    return
  const header = Buffer.from(
    '524946460000000057415645666d74201000000001000100803e0000007d0000020010006461746100000000',
    'hex',
  )
  header.writeUInt32LE(audio.length + 36, 4)
  header.writeUInt32LE(audio.length, 40)
  return Buffer.concat([header, audio])
}
function executable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}
export function localVoice() {
  const model = process.env.KEPOS_WHISPER_MODEL || join(homedir(), '.cache', 'whisper', 'ggml-base.bin')
  const cli = (process.env.PATH || '')
    .split(delimiter)
    // User launch agents on macOS typically start without Homebrew on PATH.
    .concat(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])
    .filter((dir) => dir.startsWith('/'))
    .map((dir) => join(dir, 'whisper-cli'))
    .find(executable)
  const available = Boolean(cli && statSync(model, { throwIfNoEntry: false })?.isFile())
  let busy = false
  return {
    available,
    async recognize(pcm, signal) {
      if (!available) return { status: 503 }
      if (busy) return { status: 429 }
      const audio = wav(pcm)
      if (!audio) return { status: 400 }
      busy = true
      try {
        const text = await new Promise((resolve, reject) => {
          const child = execFile(
            cli,
            ['-m', model, '-np', '-nt', '-l', 'auto', '-otxt', '-of', '-', '-f', '-'],
            { signal, timeout: 180000, maxBuffer: 128 * 1024 },
            (err, out) => (err ? reject(err) : resolve(out.trim())),
          )
          child.stdin.on('error', () => {}) // Early exit is handled by execFile.
          child.stdin.end(audio)
        })
        return text && text.length <= 8000 ? { status: 200, body: { text } } : { status: 422 }
      } catch {
        return { status: 500 }
      } finally {
        busy = false
      }
    },
  }
}

// Called by the authenticated personal host only. The relay transports JSON
// strings and expects a flat result. The ordinary remote HTTP server stays closed.
export function relayVoice(voice = localVoice()) {
  if (!voice.available) return
  return async (payload, signal) => {
    if (typeof payload !== 'string') return { status: 400 }
    if (payload.length > voiceLimit) return { status: 413 }
    let input
    try {
      input = JSON.parse(payload)
    } catch {
      return { status: 400 }
    }
    const { status, body } = await voice.recognize(input?.pcm, signal)
    return status === 200 ? { status, text: body.text } : { status }
  }
}
