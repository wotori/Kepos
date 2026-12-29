// An optional local verb on the private launcher socket. No HTTP session
// or general route forwarding. One explicit submission, one acknowledgement.
import { createConnection } from 'node:net'
import { lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { validTurn } from './turn-protocol.mjs'

const keys = ['requestId', 'id', 'branch', 'question', 'model', 'replyLength', 'thinking', 'path']
const version = 1
export const queueLimit = 64 * 1024

export function submission(data) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(data, key)) ||
    !['auto', 'short', 'medium', 'detailed'].includes(data.replyLength) ||
    !Array.isArray(data.path) ||
    data.path.length > 200 ||
    !data.path.every((key) => typeof key === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(key))
  )
    return
  const { path, ...fields } = data
  const request = { ...fields, protocol: 1, selection: { mode: 'chat' } }
  if (validTurn(request)) return { request, path }
}

// Called inside the same core scope as the web scheduler. Only the owner
// decides admission. No client can request file access or multiple models.
export async function acceptChat(raw, submit) {
  if (raw === '?') return { version }
  try {
    const data = JSON.parse(raw)
    const input = submission(data)
    if (!input) return { status: 403 }
    const { status, body } = await submit(input.request, input.path)
    if (status !== 200) return { status }
    const { job } = body
    if (job.requestId !== input.request.requestId || job.mode !== 'chat') return { status: 503 }
    return { version, requestId: job.requestId, state: job.state }
  } catch {
    return { status: 503 }
  }
}

export function privateSocket(dir) {
  if (basename(dir) !== 'conversations') return
  const base = dirname(dir)
  const folder = join(base, 'launcher')
  const path = join(folder, 'owner.sock')
  const uid = process.getuid()
  for (const [name, mask] of [
    [base, 0o022],
    [dir, 0o022],
    [folder, 0o077],
  ]) {
    const s = lstatSync(name)
    if (!s.isDirectory() || s.uid !== uid || s.mode & mask) return
  }
  const socket = lstatSync(path)
  if (socket.isSocket() && socket.uid === uid && Buffer.byteLength(path) <= 103) return path
}

// A terminal only needs ready model labels and residency. In particular,
// never return file locations, process identities or memory release keys.
export function modelMenu(models, loaded) {
  const ready = new Set(loaded)
  return models
    .filter(
      (m) =>
        !m.load &&
        typeof m.id === 'string' &&
        m.id.length <= 170 &&
        typeof m.name === 'string' &&
        m.name.length <= 256,
    )
    .map(({ id, name }) => ({
      id,
      name,
      resident: ready.has(id.startsWith('llama:') ? 'llama' : id),
    }))
}

export async function queueLink(dir, signal, data, menu = false) {
  const probe = data === undefined
  const unavailable = { status: 503 }
  const uncertain = { status: 504 }
  if (!probe && !submission(data)) return { status: 403 }
  const payload = 'chat ' + (probe ? (menu ? 'models' : '?') : JSON.stringify(data))
  if (Buffer.byteLength(payload) > queueLimit) return { status: 413 }
  let path
  try {
    path = privateSocket(dir)
  } catch {
    return unavailable
  }
  if (!path || signal?.aborted) return unavailable
  return new Promise((resolve) => {
    const socket = createConnection({ path, signal })
    let reply = '',
      sent = false
    socket.setEncoding('utf8')
    socket.setTimeout(menu ? 12000 : probe ? 500 : 5000, () => socket.destroy())
    socket.once('connect', () => {
      sent = true
      socket.end(payload)
    })
    socket.on('error', () => socket.destroy())
    socket.on('data', (chunk) => {
      reply += chunk
      if (reply.length > (menu ? queueLimit * 4 : 512)) socket.destroy()
    })
    socket.once('end', () => {
      try {
        const value = JSON.parse(reply)
        if ([400, 403, 409, 413, 429].includes(value?.status)) return resolve({ status: value.status })
        if (value.version !== version) return resolve(uncertain)
        if (menu) {
          if (!Array.isArray(value.models)) return resolve(unavailable)
          const loaded = value.models
            .filter((m) => m.resident === true)
            .map((m) => (m.id.startsWith('llama:') ? 'llama' : m.id))
          return resolve({ models: modelMenu(value.models, loaded), loaded })
        }
        if (probe) return resolve({ version, ...(value.live === 1 && { live: 1 }) })
        if (value.requestId !== data.requestId || typeof value.state !== 'string') return resolve(uncertain)
        resolve({ requestId: data.requestId, state: value.state })
      } catch {
        resolve(uncertain)
      }
    })
    socket.once('close', () => resolve(sent ? uncertain : unavailable))
  })
}
