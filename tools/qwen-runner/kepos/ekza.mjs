// Compatibility transport for the external Ekza launcher. This adapter
// checks peer identity and maps callbacks. Rust owns every chat, permission,
// prompt, budget, tool and SQLite operation. Never retry a dropped request.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { webAssets } from './assets.mjs'
import { diagramAssets } from '../diagrams.mjs'
import { json, stream, readBody } from './http.mjs'

const binary = fileURLToPath(new URL('../../kepos-core/target/release/kepos-native', import.meta.url))
const limit = 6 * 1024 * 1024

export function ekzaServer(dir, gpu, access, { branchAgent = false } = {}) {
  if (
    !access?.restricted ||
    typeof access.authenticated !== 'function' ||
    typeof access.accepts !== 'function' ||
    typeof access.pair !== 'function' ||
    !access.origin
  )
    throw Error('Private session required')
  if (branchAgent && (branchAgent !== true || gpu.structured !== true))
    throw Error('Branch agent requires a structured personal GPU adapter.')
  if (!Number.isSafeInteger(gpu.contextSize) || gpu.contextSize < 1)
    throw Error('Rust requires a bounded personal GPU context.')
  // Only the launcher binds adapters. Never turn a browser string into an
  // Ollama request, or mutate the model for another tab or an in-flight turn.
  const adapters = [gpu, ...(gpu.alternatives ?? [])]
  const byId = new Map(adapters.map((adapter) => ['ollama:' + adapter.model, adapter]))
  if (
    byId.size !== adapters.length ||
    adapters.length > 16 ||
    adapters.some(
      (adapter) =>
        !adapter.model ||
        adapter.contextSize !== gpu.contextSize ||
        (gpu.structured === true && adapter.structured !== true) ||
        (gpu.attachments === true && adapter.attachments !== true),
    )
  )
    throw Error('Expected distinct models on the same personal GPU with compatible capabilities.')
  async function inspect(op, signal) {
    const rows = await Promise.all(
      adapters.map(async (adapter) => {
        const row = { model: adapter.model, label: adapter.label, thinking: adapter.thinking }
        if (op === 'loaded') {
          const active = await adapter.loaded()
          return active ? { ...row, bytes: active.bytes } : null
        }
        try {
          await adapter.check(signal)
          return row
        } catch {
          // An optional missing build must not disable the rest of the catalog.
          return null
        }
      }),
    )
    const models = rows.filter(Boolean)
    if (op === 'check' && !models.length) throw Error('No approved local models available.')
    return { models, computer: gpu.computer }
  }
  const device = {
    alternatives: adapters.slice(1).map((adapter) => adapter.model),
    model: gpu.model,
    contextSize: gpu.contextSize,
    attachments: gpu.attachments === true,
    branchAgent,
    artStream: gpu.artStream === true && gpu.structured === true,
  }
  const assets = webAssets('owner', () => 'oled')
  const diagram = diagramAssets()
  const child = spawn(binary, ['relay'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const jobs = new Map()
  let next = 0,
    stopped = false

  function stop() {
    if (stopped) return
    stopped = true
    child.stdin.destroy()
    child.kill()
    for (const { res, gpuCall } of jobs.values()) {
      gpuCall?.abort()
      if (res.headersSent) res.destroy()
      else if (!res.destroyed) json(res, 503)
    }
    jobs.clear()
  }
  function send(frame) {
    if (stopped) return
    if (child.stdin.writableLength > 16 * 1024 * 1024) return stop()
    child.stdin.write(JSON.stringify(frame) + '\n')
  }
  child.once('error', stop)
  child.once('exit', stop)
  child.stdin.once('error', stop)
  child.stdout.once('error', stop)
  send({ dir: resolve(dir), device })

  async function ask(job, { id, seq, query }) {
    const controller = new AbortController()
    job.gpuCall = controller
    job.seq = seq
    const signal = controller.signal
    try {
      let value = null
      if (query.op === 'check' || query.op === 'loaded') value = await inspect(query.op, signal)
      else if (query.op === 'generate') {
        const adapter = byId.get(query.model)
        if (!adapter) throw Error('Unknown personal model.')
        const result = await adapter.generate(query.messages, {
          signal,
          maxTokens: query.maxTokens,
          threads: query.threads ?? undefined,
          think: adapter.thinking !== false && query.think,
          ...(adapter.structured === true && query.schema ? { schema: query.schema } : {}),
          onText(text) {
            signal.throwIfAborted()
            if (job.gpuCall === controller && typeof text === 'string') send({ kind: 'delta', id, seq, text })
          },
        })
        value = { reason: result?.reason, tokens: result?.tokens, promptTokens: result?.promptTokens }
      } else throw Error('Unexpected request')
      if (!signal.aborted) send({ kind: 'reply', id, seq, value })
    } catch {
      if (!signal.aborted) send({ kind: 'failed', id, seq })
    } finally {
      if (job.gpuCall === controller) job.gpuCall = null
    }
  }

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    try {
      const frame = JSON.parse(line)
      if (frame.kind === 'ready') return
      const job = jobs.get(frame.id)
      if (!job) return
      if (frame.kind === 'ask') return void ask(job, frame)
      if (frame.kind === 'abort') {
        if (job.seq === frame.seq) job.gpuCall?.abort()
        return
      }
      const { res } = job
      if (frame.kind === 'event') {
        job.write ??= stream(res)
        job.write(frame.event)
        return
      }
      if (frame.kind !== 'done') return stop()
      jobs.delete(frame.id)
      if (job.write) {
        if (frame.status !== 200) job.write({ error: 'Ответ прерван. Обновите историю перед повтором.' })
        res.end()
      } else json(res, frame.status, frame.body)
    } catch {
      stop()
    }
  })

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    )
    if (!(await access.accepts(req))) return json(res, 403)
    if (req.method === 'GET' && (diagram(req.url, access.origin, res) || assets(req.url, res, true, true)))
      return
    if (req.method !== 'POST' || req.headers.origin !== access.origin) return json(res, 403)
    if (req.url === '/pair') {
      const result = await access.pair((await readBody(req, 128)).code, req)
      return json(res, result.status, result.status === 200 ? { token: result.token } : {})
    }
    if (!(await access.authenticated(req))) return json(res, 403)
    if (stopped) return json(res, 503)
    if (jobs.size >= 12) return json(res, 429)
    const chunks = []
    let size = 0
    for await (const part of req) {
      size += part.length
      if (size > limit) return json(res, 413)
      chunks.push(part)
    }
    if (res.destroyed) return
    if (stopped) return json(res, 503)
    if (jobs.size >= 12) return json(res, 429)
    const id = ++next
    jobs.set(id, { res })
    res.once('close', () => {
      const job = jobs.get(id)
      if (!job) return
      jobs.delete(id)
      job.gpuCall?.abort()
      send({ kind: 'cancel', id })
    })
    send({ kind: 'request', id, route: req.url, raw: Buffer.concat(chunks).toString('utf8') || '{}' })
  }
  const server = createServer((req, res) =>
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy()
      else if (!res.destroyed) json(res, 403)
    }),
  )
  server.once('close', stop)
  return { server, stop }
}
