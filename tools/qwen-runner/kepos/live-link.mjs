// Foreground text over the existing same-user launcher. Unlike a queued
// request the client keeps its write side open: EOF cancels generation.
import { createConnection } from 'node:net'
import { once } from 'node:events'
import { privateSocket, queueLimit, submission } from './queue-link.mjs'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const outputLimit = 64000
const maxLine = 512 * 1024
const statuses = new Set([400, 403, 409, 412, 413, 422, 503, 504])
const diagnostic = (error) =>
  ['branch', 'stale', 'ENOENT'].includes(error?.code || error?.message)
    ? 409
    : error?.message === 'context'
      ? 422
      : 504

export async function serveLive(socket, raw, run) {
  const controller = new AbortController()
  socket.setTimeout(310000)
  socket.once('close', () => controller.abort())
  let seq = 0,
    requestId
  function write(item, last = false) {
    if (socket.destroyed || socket.writableEnded) return
    const line = JSON.stringify({ requestId, seq: ++seq, ...item }) + '\n'
    if (last) socket.end(line)
    else socket.write(line)
  }
  try {
    const input = submission(JSON.parse(raw))
    if (!input) return write({ status: 403 }, true)
    const { request, path } = input
    requestId = request.requestId
    let receipt,
      failure,
      size = 0
    const result = await run(request, path, controller.signal, (event) => {
      if (event.requestId !== requestId || receipt || failure) throw Error('event')
      if (event.type === 'delta' && event.text) {
        size += event.text.length
        if (typeof event.text !== 'string' || size > outputLimit) throw Error('limit')
        write({ text: event.text })
      } else if (event.type === 'result') {
        if (
          !size ||
          event.branch !== request.branch ||
          event.execution?.mode !== 'chat' ||
          event.execution.outcome !== 'completed'
        )
          throw Error('receipt')
        const { id, turn, energy } = event
        receipt = { id, turn, energy }
      } else if (event.type === 'error') failure = event.code === 'stale' ? 409 : 504
      // Never forward reasoning, context, internal errors or file handles.
    })
    if (receipt && result.streamed) return write({ receipt }, true)
    write({ status: failure ?? (statuses.has(result.status) ? result.status : 504) }, true)
  } catch (error) {
    write({ status: diagnostic(error) }, true)
  }
}

export async function liveLink(dir, signal, data, emit) {
  if (!submission(data)) return { status: 403 }
  const payload = 'live ' + JSON.stringify(data) + '\n'
  if (Buffer.byteLength(payload) > queueLimit) return { status: 413 }
  let socket,
    sent = false
  try {
    const path = privateSocket(dir)
    if (!path || signal?.aborted) return { status: 503 }
    socket = createConnection({ path, signal })
    socket.setTimeout(310000, () => socket.destroy())
    await once(socket, 'connect')
    sent = true
    socket.write(payload)
    socket.setEncoding('utf8')
    let buffer = '',
      size = 0,
      seq = 0,
      receipt,
      status
    for await (const chunk of socket) {
      buffer += chunk
      let pos
      while ((pos = buffer.indexOf('\n')) >= 0) {
        if (status || receipt || pos > maxLine) throw Error('closed')
        const event = JSON.parse(buffer.slice(0, pos))
        buffer = buffer.slice(pos + 1)
        if (event.requestId !== data.requestId || event.seq !== ++seq || Object.keys(event).length !== 3)
          throw Error('frame')
        if (statuses.has(event.status)) status = event.status
        else if (typeof event.text === 'string' && event.text) {
          size += event.text.length
          if (size > outputLimit) throw Error('limit')
          emit({ text: event.text })
        } else if (event.receipt && size) {
          const { id, turn, energy } = event.receipt
          if (
            typeof id !== 'string' ||
            !uuid.test(id) ||
            (data.id && id !== data.id) ||
            typeof turn !== 'string' ||
            !uuid.test(turn)
          )
            throw Error('receipt')
          receipt = { id, turn, ...(energy && { energy }) }
        } else throw Error('frame')
      }
      if (buffer.length > maxLine) throw Error('line')
    }
    if (buffer || (!status && !receipt)) throw Error('incomplete')
    if (status) return { status }
    emit(receipt)
    return {}
  } catch {
    // Never switch to a second provider after attempting a live handoff.
    return { status: sent ? 504 : 503 }
  } finally {
    socket?.destroy()
  }
}
