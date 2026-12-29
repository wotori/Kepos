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
  let current = opening
  let seq = 1
  function requireStep(step) {
    ensure(current?.type === 'propose' && current.seq === seq && current.step === step)
  }
  requireStep(task.operation === 'list' ? 'list' : 'bind')
  async function observe(step, observation) {
    requireStep(step)
    // Invalidate before yielding. A late or repeated call cannot spend
    // the same step or reuse an earlier candidate's verification.
    current = undefined
    const reply = await request({ type: 'observed_step', seq, observation })
    ensure(
      reply.seq === ++seq && (reply.type === 'propose' || reply.type === 'receipt') && !('plan' in reply),
    )
    current = reply
  }
  function finish(operation, check, publish, outcome = 'completed') {
    const receipt = current
    current = undefined
    ensure(
      receipt?.type === 'receipt' &&
        receipt.seq === seq &&
        receipt.operation === operation &&
        receipt.check === check &&
        receipt.publish === publish &&
        receipt.outcome === outcome,
    )
  }
  return {
    plan: opening.plan,
    flow: {
      get step() {
        return current?.type === 'propose' ? current.step : undefined
      },
      requireStep,
      observe,
      finish,
    },
  }
}
