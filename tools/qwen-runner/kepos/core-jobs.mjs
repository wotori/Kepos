// Recovery and finalization get facts about host evidence, never queue
// entries, model text, identifiers, paths, or any authority to start work.
import { withCore, CoreTransportError } from './core-transport.mjs'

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
