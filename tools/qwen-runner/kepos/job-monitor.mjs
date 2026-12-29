// Read-only view for another local client. Never create a scheduler, replay a
// job, recover the queue or derive file authority from a persisted result.
import { isDeepStrictEqual } from 'node:util'
import { withCore, CoreTransportError } from './core-transport.mjs'
import { isExecution } from './turn-protocol.mjs'
import { jobCapacity, jobLifetime } from './task-store.mjs'

const states = new Set([
  'running',
  'queued',
  'unknown',
  'paused',
  'completed',
  'needs_input',
  'failed',
  'cancelled',
])

function evidence(row) {
  const { state, updatedAt, question, model, mode } = row
  if (
    !states.has(state) ||
    !Number.isSafeInteger(updatedAt) ||
    updatedAt < 0 ||
    typeof question !== 'string' ||
    question.length > 8000 ||
    typeof model !== 'string' ||
    model.length > 170 ||
    !['chat', 'agent'].includes(mode)
  )
    throw new CoreTransportError()
  const execution = typeof row.execution === 'string' ? JSON.parse(row.execution) : null
  const committed =
    row.id && row.branch && row.turn && isExecution(execution) && execution.mode === mode
      ? execution.outcome
      : null
  return { state, updatedAt, committed, pending: !!row.pending }
}

async function project(snapshot, signal) {
  if (!snapshot.length) return []
  if (snapshot.length > jobCapacity) throw new CoreTransportError()
  const rows = snapshot.map(evidence)
  const { type, entries } = await withCore(signal, (send) => send({ type: 'observe', rows }))
  if (type !== 'observed' || !Array.isArray(entries) || entries.length !== rows.length)
    throw new CoreTransportError()
  const seen = new Set()
  return entries.map((entry) => {
    const { index, state, linked } = entry ?? {}
    if (!Number.isInteger(index) || !rows[index] || seen.has(index) || !states.has(state))
      throw new CoreTransportError()
    seen.add(index)
    const { committed } = rows[index]
    if (
      linked !== (committed !== null) ||
      (linked && state !== committed) ||
      (!linked && ![rows[index].state, 'unknown'].includes(state))
    )
      throw new CoreTransportError()
    const { question, model, mode, updatedAt, id, branch, turn } = snapshot[index]
    // The core never supplies a destination, question, model or request id.
    return { state, question, model, mode, updatedAt, ...(linked ? { id, branch, turn } : {}) }
  })
}

export async function observeJobs(store, signal) {
  // A deletion or publication can race the IPC call. Re-read the projection
  // once and retry only the observation. No transaction spans the await.
  const since = Date.now() - jobLifetime
  let snapshot = store.monitor(since)
  for (let attempt = 0; attempt < 2; attempt++) {
    const jobs = await project(snapshot, signal)
    signal?.throwIfAborted()
    const current = store.monitor(since)
    if (isDeepStrictEqual(snapshot, current)) return { jobs }
    snapshot = current
  }
  return { status: 503, error: 'Очередь обновилась. Повторите просмотр.' }
}
