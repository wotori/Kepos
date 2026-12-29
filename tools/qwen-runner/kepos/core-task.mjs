// An active phase owns one controller. Model calls, including continuations
// and repairs, share it. Draft content belongs to a separate editing session.
// Drop the controller before giving the host a candidate for publication.
import { reserveNative } from './core-context.mjs'
import { beginWork } from './core-workflow.mjs'
import { withCore, CoreTransportError } from './core-transport.mjs'
import { BudgetError } from './task-budget.mjs'

async function admit(request, probe) {
  const result = await request({ type: 'admit', probe })
  if (result.type === 'calls_exhausted')
    throw new BudgetError('Исчерпан общий лимит вызовов модели для задания.')
  if (result.type === 'tokens_exhausted')
    throw new BudgetError('Исчерпан общий лимит токенов задания. Разбейте задачу на меньшие шаги.')
  if (result.type !== 'allow' || !Number.isSafeInteger(result.limit) || result.limit < 1)
    throw new CoreTransportError()
  // The host independently enforces the active user's ceilings in taskBudget.
  return result.limit
}

async function dispatch(request, intent, agent, decision, attached) {
  const task = {
    operation: intent.operation,
    decision,
    strategy: agent.strategy,
    max_repairs: agent.maxRepairs,
    run: intent.run === true,
    traceback: !!intent.traceback,
    retry: intent.retry === true,
    target: attached ? 'matched' : 'none',
  }
  const work = await beginWork(request, task, intent.condition ?? 'always')
  if (!work) return
  const { plan, flow } = work
  const allowed = {
    create: 'generate',
    edit: agent.strategy === 'repair' ? 'edit' : 'generate',
    list: 'list',
    run: 'run',
  }
  // An executor is never allowed to upgrade permissions, bypass a check,
  // re-use a traceback as chat history or expand the user-selected strategy.
  if (
    plan?.type !== 'dispatch' ||
    decision !== intent.operation ||
    plan.executor !== allowed[decision] ||
    plan.check !== task.run ||
    !Number.isInteger(plan.max_repairs) ||
    plan.max_repairs < 0 ||
    plan.max_repairs > (agent.strategy === 'once' ? 0 : agent.maxRepairs) ||
    !Number.isInteger(plan.history_pairs) ||
    plan.history_pairs < 0 ||
    plan.history_pairs > (task.traceback ? 0 : 3)
  )
    throw new CoreTransportError()
  return { ...plan, flow }
}

export function withController(budget, use) {
  return withCore(budget.signal, async (request) => {
    const scoped = budget.withAdmission(
      (probe) => admit(request, probe),
      (messages, capacity, requested, count, signal) =>
        reserveNative(messages, capacity, requested, count, signal ?? budget.signal, request),
    )
    return use(scoped, request)
  })
}

export function withTaskPolicy(rust, budget, use) {
  if (!rust) return use(budget)
  return withController(budget, (scoped, request) =>
    use(scoped, (intent, agent, decision, attached) => dispatch(request, intent, agent, decision, attached)),
  )
}
