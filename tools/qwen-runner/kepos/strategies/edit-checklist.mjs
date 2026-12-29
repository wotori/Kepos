// An optional local strategy. Only the current request can supply goals.
// The planner and assessor get no tool calls, file handles or chat history.
import { CoreTransportError } from '../core-transport.mjs'
import { BudgetError } from '../task-budget.mjs'

const expect = (ok) => {
  if (!ok) throw new CoreTransportError()
}
const invalid = () => {
  throw new BudgetError('Не удалось выделить пункты плана. Перечислите изменения отдельными предложениями.')
}

function bind(request, goals) {
  let cursor = 0
  const seen = new Set()
  return goals.map(({ quote, symbol }) => {
    const start = request.indexOf(quote, cursor)
    if (
      start < 0 ||
      quote.trim().length < 3 ||
      seen.has(quote) ||
      (symbol &&
        (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(symbol) || !quote.split(/[^\p{L}\p{N}_]+/u).includes(symbol)))
    )
      invalid()
    seen.add(quote)
    cursor = start + quote.length
    return { start, end: cursor, symbol }
  })
}

function validateAssessment(plan, count) {
  const { properties, changes, instruction, limit } = plan ?? {}
  expect(
    typeof instruction === 'string' &&
      instruction &&
      limit === 128 &&
      Array.isArray(changes) &&
      changes.length > 0 &&
      changes.length <= 16 &&
      properties &&
      Object.keys(properties).length === count,
  )
  const fields = []
  for (let n = 1; n <= count; n++) {
    const name = 'goal_' + n
    const spec = properties[name]
    expect(
      spec?.type === 'integer' &&
        spec.minimum === 0 &&
        spec.maximum === changes.length &&
        Array.isArray(spec.enum) &&
        spec.enum[0] === 0 &&
        spec.enum.every(
          (id, i, ids) => Number.isSafeInteger(id) && id <= changes.length && (!i || id > ids[i - 1]),
        ),
    )
    fields.push(name)
  }
  return fields
}

export async function beginChecklist({ ask, stage, budget }, task, planner) {
  expect(
    typeof planner?.instruction === 'string' &&
      planner.instruction &&
      planner.limit === 384 &&
      planner.properties?.goals?.type === 'array' &&
      Object.keys(planner.properties).length === 1,
  )
  stage('Rust · Составляю план правки…')
  const { goals } = await ask(
    [
      { role: 'system', content: planner.instruction },
      { role: 'user', content: task.request },
    ],
    planner.properties,
    planner.limit,
    'route',
  )
  const anchors = bind(task.request, goals)
  let pendingGoals = goals.map((_, i) => i + 1)
  let candidate = task.source
  return {
    start: {
      type: 'start_checklist',
      goals: anchors,
      request_units: task.request.length,
      source: task.source,
      max_repairs: task.maxRepairs,
    },
    input() {
      return { goals: goals.map(({ quote }, i) => ({ id: i + 1, quote })), pendingGoals }
    },
    progress() {
      return 'По плану · ' + (goals.length - pendingGoals.length) + ' из ' + goals.length + ' · '
    },
    repair() {
      pendingGoals = goals.map((_, i) => i + 1)
    },
    applied(step) {
      expect(
        step.old &&
          candidate.includes(step.old) &&
          candidate.indexOf(step.old) === candidate.lastIndexOf(step.old),
      )
      candidate = candidate.replace(step.old, () => step.new)
    },
    async assess(request, state, revision) {
      expect(state.type === 'assess_goals' && state.revision === revision)
      const plan = state.assessment
      const names = validateAssessment(plan, goals.length)
      const changes = plan.changes.map(({ id, original_line, line, before, after, context }, i) => {
        expect(
          id === i + 1 &&
            Number.isSafeInteger(original_line) &&
            original_line >= 1 &&
            Number.isSafeInteger(line) &&
            line >= 1 &&
            before !== after &&
            [before, after, context].every((s) => typeof s === 'string') &&
            task.source.includes(before) &&
            candidate.includes(after) &&
            candidate.includes(context),
        )
        return { id, original_line, line, before, after, context }
      })
      stage('Rust · Сверяю изменения с планом…')
      const answer = await ask(
        [
          { role: 'system', content: plan.instruction },
          {
            role: 'user',
            content: JSON.stringify({ request: task.request, goals: this.input().goals, changes }),
          },
        ],
        plan.properties,
        plan.limit,
        'route',
      )
      const proof = names.map((name) => {
        const id = answer[name]
        if (!plan.properties[name].enum.includes(id))
          throw new BudgetError('Не удалось подтвердить соответствие правок плану.')
        return id
      })
      budget.check()
      const decision = await request({ type: 'grade_goals', revision, proof })
      if (decision.type === 'failed') return decision
      expect(decision.revision === revision)
      pendingGoals = proof.flatMap((id, i) => (id ? [] : [i + 1]))
      if (pendingGoals.length) {
        expect(
          decision.type === 'continue_goals' &&
            Array.isArray(decision.pending) &&
            decision.pending.length === pendingGoals.length &&
            decision.pending.every((n, i) => n === pendingGoals[i] - 1),
        )
        return { ...decision, type: 'observe', issue: null }
      }
      expect(decision.type === 'verify' && decision.source === candidate)
      stage('Rust · План сверен · ' + goals.length + ' из ' + goals.length)
      return decision
    },
  }
}
