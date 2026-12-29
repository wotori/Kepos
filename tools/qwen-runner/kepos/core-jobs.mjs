// Recovery, scheduling and finalization get facts about host evidence, never queue
// entries, model text, identifiers, paths, or any authority to start work.
import { withCore, CoreTransportError } from './core-transport.mjs'

// Called only for a free model slot with at least one queued job. The host
// rejects a reordered or retargeted selection before checking live authority.
export async function scheduleJob(rows, signal) {
  const choice = await withCore(signal, (request) => request({ type: 'schedule', rows }))
  const index = rows.findIndex((row) => row.state === 'queued')
  if (index < 0 || choice.index !== index) throw new CoreTransportError()
  const source = rows[index].source
  if (choice.type === 'pause_dependency' && source.kind !== 'none') return choice
  if (choice.type !== 'dispatch' || source.kind === 'stale') throw new CoreTransportError()
  if (choice.previous !== (source.kind === 'previous' ? source.index : null)) throw new CoreTransportError()
  return choice
}

export async function recoverJobs(rows, signal) {
  if (!rows.length) return []
  const result = await withCore(signal, (request) => request({ type: 'recover', rows }))
  const actions = result.actions
  if (
    result.type !== 'recovered' ||
    !Array.isArray(actions) ||
    actions.length !== rows.length ||
    !actions.every((action, i) => {
      const row = rows[i]
      if (row.receipt) return action === 'receipt'
      if (row.state === 'unknown') return action === 'keep'
      if (row.pending || row.state === 'running') return action === 'unknown'
      return row.state === 'queued' ? action === 'pause' : action === 'keep'
    })
  )
    throw new CoreTransportError()
  return actions
}

export async function resolveJob(facts, signal) {
  const { type, action } = await withCore(signal, (request) => request({ type: 'resolve', facts }))
  if (type !== 'resolved' || !['receipt', 'unknown', 'pause', 'cancel', 'fail'].includes(action))
    throw new CoreTransportError()
  if ((action === 'receipt') !== facts.receipt) throw new CoreTransportError()
  if (!facts.receipt && (facts.pending || facts.ambiguous) && action !== 'unknown')
    throw new CoreTransportError()
  return action
}
