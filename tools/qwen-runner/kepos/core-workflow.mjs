// An owner opens one workflow after both the direct request and the router
// authorize the operation. Only the host observes versioned files and checks.
// Never use a model response as a sequence number, observation or receipt.
import { CoreTransportError } from './core-transport.mjs'

const ensure = (ok) => {
  if (!ok) throw new CoreTransportError()
}

export async function beginWork(request, task, condition) {
  const opening = await request({ type: 'begin_work', task, condition })
  if (task.decision === 'chat') {
    ensure(opening.type === 'declined')
    return
  }
  const flow = steps(
    request,
    opening,
    'receipt',
    (receipt, operation, check, publish, outcome = 'completed') =>
      receipt.operation === operation &&
      receipt.check === check &&
      receipt.publish === publish &&
      receipt.outcome === outcome,
  )
  flow.requireStep(task.operation === 'list' ? 'list' : 'bind')
  return { plan: opening.plan, flow }
}

export async function beginReview(request, count, agent) {
  const opening = await request({
    type: 'begin_review',
    count,
    strategy: agent.strategy,
    max_repairs: agent.maxRepairs,
  })
  ensure(!('plan' in opening))
  const flow = steps(
    request,
    opening,
    'review_receipt',
    (receipt, outcome, repairs) =>
      receipt.publish === false &&
      receipt.count === count &&
      receipt.repairs === repairs &&
      receipt.outcome === outcome,
  )
  flow.requireStep('bind_set')
  return flow
}

function steps(request, opening, terminal, validate) {
  let current = opening
  let seq = 1
  function requireStep(step) {
    ensure(current?.type === 'propose' && current.seq === seq && step !== undefined && current.step === step)
  }
  async function observe(step, observation) {
    requireStep(step)
    // Invalidate before yielding. A late or repeated call cannot spend
    // the same step or reuse an earlier candidate's verification.
    current = undefined
    const reply = await request({ type: 'observed_step', seq, observation })
    ensure(reply.seq === ++seq && (reply.type === 'propose' || reply.type === terminal) && !('plan' in reply))
    current = reply
  }
  function finish(...expected) {
    const receipt = current
    current = undefined
    ensure(receipt?.type === terminal && receipt.seq === seq && validate(receipt, ...expected))
  }
  return {
    get step() {
      return current?.type === 'propose' ? current.step : undefined
    },
    requireStep,
    observe,
    finish,
  }
}
