// The scheduler provides one ordered branch, including hosted jobs whose
// first answer has not been saved yet. In Rust mode the local writer looks
// up prior instructions in its journal. The call is synchronous so no HTTP callback
// can change the snapshot before the chosen position is bound to an ID.
import { actionIntent } from './action-intent.mjs'

const plans = new WeakMap()
function plan({ request }) {
  if (!plans.has(request)) {
    const intent = request.selection.mode === 'agent' && actionIntent(request.question)
    const operation = ['create', 'edit', 'run'].includes(intent?.operation) ? intent.operation : 'other'
    plans.set(request, { operation, name: intent?.name })
  }
  return plans.get(request)
}

export function submission(control, prior, job, rust = false) {
  const attached = !!job.request.selection.target
  const explicit = job.explicit ? prior.findIndex((row) => row.requestId === job.explicit) : null
  if (explicit === -1) return { action: 'reject' }
  if (rust && job.request.selection.mode === 'agent' && !attached) {
    const { id, branch, group, request } = job
    if (!request.question.isWellFormed()) return { action: 'reject' }
    const { action, previous } = control({
      type: 'bind',
      id,
      branch,
      group,
      explicit,
      question: request.question,
      rows: prior.map((row) => ({ request: row.requestId, state: row.state, output: row.output?.name })),
    })
    if (action === 'reject' || action === 'stale') return { action }
    if (explicit !== null && previous !== explicit) throw Error('dependency')
    if (previous !== null) {
      const source = prior[previous]
      if (source?.request.selection.mode !== 'agent' || (explicit === null && !active(source.state)))
        throw Error('dependency')
    }
    return { action, dependsOn: previous === null ? undefined : prior[previous].requestId }
  }
  const { operation, name } = rust ? { operation: 'other' } : plan(job)
  const usesFile = !attached && ['edit', 'run'].includes(operation)
  const names = new Map()
  const rows = prior.map((row) => {
    if (!usesFile) return { state: row.state, operation: 'other', matches: false }
    const before = plan(row)
    const target =
      row.output?.name ||
      before.name ||
      row.request.selection.target?.name ||
      (before.operation === 'edit' && names.get(row.dependsOn))
    if (target && ['create', 'edit'].includes(before.operation)) names.set(row.requestId, target)
    const matches = !name || name === target
    return { state: row.state, operation: before.operation, matches }
  })
  const { action, previous } = control({ type: 'submit', rows, operation, attached, explicit })
  if (action === 'reject') return { action }
  // An owner never accepts an unrelated source returned by the transport.
  if (explicit !== null && previous !== explicit) throw Error('dependency')
  if (previous !== null) {
    const source = rows[previous]
    if (!usesFile || !source?.matches || !['create', 'edit'].includes(source.operation))
      throw Error('dependency')
  }
  return { action, dependsOn: previous === null ? undefined : prior[previous].requestId }
}

export function requiresFile(control, question, rust) {
  if (rust) return !question.isWellFormed() || control({ type: 'reselect', question })
  return ['edit', 'run'].includes(actionIntent(question)?.operation)
}

export function review(control, branch, job, type, options) {
  const rows = branch.map((row) => ({ state: row.state, dependent: row.dependsOn === job.requestId }))
  return control({ type, rows, index: branch.indexOf(job), ...options }).action
}

// Compatibility policy for the default host without a Rust installation.
const active = (state) => ['queued', 'running', 'paused'].includes(state)
export function localControl({
  type,
  rows,
  index,
  state,
  operation,
  attached,
  explicit,
  confirmed,
  available,
}) {
  switch (type) {
    case 'submit': {
      let previous = null
      if (!attached && ['edit', 'run'].includes(operation)) {
        const match = rows.findLastIndex(
          (row, i) =>
            row.matches &&
            ['create', 'edit'].includes(row.operation) &&
            (explicit === null ? active(row.state) : i === explicit),
        )
        if (match >= 0) previous = match
      }
      if (explicit !== null && previous === null) return { action: 'reject' }
      return {
        action: rows.some((r) => ['paused', 'unknown'].includes(r.state)) ? 'hold' : 'enqueue',
        previous,
      }
    }
    case 'resume':
      if (!confirmed) return { action: 'reject' }
      if (rows[index].state !== 'paused') return { action: 'not_paused' }
      if (rows.some((r, i) => r.state === 'unknown' || (i < index && r.state === 'paused')))
        return { action: 'blocked' }
      return { action: available ? 'resume' : 'reselect' }
    case 'remove':
      if (active(rows[index].state)) return { action: 'active' }
      return { action: rows.some((r) => r.dependent && active(r.state)) ? 'dependent' : 'remove' }
    case 'cancel':
      return { action: state === 'running' ? 'abort' : active(state) ? 'cancel' : 'keep' }
    default:
      throw Error('queue command')
  }
}
