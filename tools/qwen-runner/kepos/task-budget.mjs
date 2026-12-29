import { estimatePrompt } from './context-meter.mjs'

export class BudgetError extends Error {}

// A repair strategy may branch into four continuations per attempt. These
// limits apply to the entire user action, across files, plans and retries.
export const taskLimits = Object.freeze({ maxCalls: 12, maxOutput: 32768, durationMs: 300000 })

const valid = (value) => Number.isSafeInteger(value) && value >= 0
const tokenFailure = 'Исчерпан общий лимит токенов задания. Разбейте задачу на меньшие шаги.'

// The provider can know completion tokens even when the prompt is estimated.
// A live reading, on the other hand, may still be the initial zero when a
// stream fails before the next progress update.
function consumption(response, latest, bytes, messages) {
  const counts = response?.usage ?? latest
  const exact = [
    response?.usage?.estimated === false ? response.usage.output : undefined,
    response?.tokens,
    response?.energy?.tokens,
    latest?.estimated === false ? latest.output : undefined,
  ].find((n) => valid(n) && (n > 0 || !bytes))
  const output =
    exact ??
    (valid(response?.usage?.output) && (response.usage.output > 0 || !bytes)
      ? response.usage.output
      : Math.max(valid(latest?.output) ? latest.output : 0, Math.ceil(bytes / 3)))
  const input = valid(counts?.input) ? counts.input : estimatePrompt(messages)
  const estimated = !valid(counts?.input) || exact === undefined || counts.estimated !== false
  return { usage: { input, output, estimated }, exact }
}

// A partial reading cannot describe the cost of the whole task. Keep the
// inference time and sample count, omit any unavailable measurement.
export function aggregate(points, calls) {
  if (!points.length || points.length !== calls) return
  const total = (key) => points.reduce((sum, p) => sum + p[key], 0)
  const energy = { mode: points[0].mode, seconds: total('seconds'), samples: total('samples') }
  if (points.every((p) => p.source === points[0].source)) {
    if (points[0].source) energy.source = points[0].source
    for (const key of ['wh', 'batteryPct'])
      if (points.every((p) => Number.isFinite(p[key]))) energy[key] = total(key)
  }
  if (points.every((p) => valid(p.tokens))) energy.tokens = total('tokens')
  return energy
}

/**
 * One exclusive budget per owner action. Share it across the route, files,
 * continuations and diagnostics. Only the host chooses a model and limits.
 * The provider enforces the remaining generation allowance per call. Prompt
 * tokens are accounted separately because each call has its own context.
 * @typedef {'route'|'draft'|'part'|'repair'} CallKind
 * @typedef {{input:number,output:number,estimated:boolean}} Usage
 * @typedef {{finishReason:'stop'|'length',usage:Usage,energy?:object}} Generation
 */
export function taskBudget({
  model,
  generate,
  power = {},
  signal: ownerSignal,
  emit = () => {},
  deadline = Date.now() + taskLimits.durationMs,
  maxCalls = taskLimits.maxCalls,
  maxOutput = taskLimits.maxOutput,
}) {
  if (!valid(maxCalls) || !valid(maxOutput) || !valid(deadline)) throw Error('budget')
  maxCalls = Math.min(maxCalls, taskLimits.maxCalls)
  maxOutput = Math.min(maxOutput, taskLimits.maxOutput)
  const start = Date.now()
  deadline = Math.min(deadline, start + taskLimits.durationMs)
  const timeout = AbortSignal.timeout(Math.max(0, deadline - start))
  const signal = ownerSignal ? AbortSignal.any([ownerSignal, timeout]) : timeout
  const points = []
  const totals = { calls: 0, parts: 0, repairs: 0, input: 0, output: 0, estimated: false }
  // Ollama tags may be replaced in place. Legacy llama identifiers can
  // point at a different model after a server restart. Recheck each call.
  let identity
  function bindModel(current) {
    if (identity === undefined) identity = current
    if (current !== identity)
      throw new BudgetError(
        'Модель была заменена во время задания. Проверьте выбор модели и повторите запрос.',
      )
  }
  let running = false,
    overrun = false
  function check() {
    ownerSignal?.throwIfAborted()
    if (Date.now() >= deadline || timeout.aborted)
      throw new BudgetError('Закончилось время на выполнение задания.')
    if (totals.output > maxOutput) throw new BudgetError(tokenFailure)
    if (overrun) throw new BudgetError('Модель превысила лимит токенов одного вызова.')
  }
  function snapshot() {
    return { ...totals, maxCalls, maxOutput, elapsedMs: Math.max(0, Date.now() - start) }
  }
  function report(provisional) {
    if (signal.aborted) return
    const budget = snapshot()
    if (provisional && valid(provisional.input) && valid(provisional.output)) {
      budget.input += provisional.input
      budget.output += provisional.output
      budget.estimated ||= provisional.estimated !== false
    }
    emit({ budget })
  }

  /**
   * @param {CallKind} kind
   * @returns {Promise<Generation>}
   */
  async function invoke(admit, reserve, messages, onChunk, limit, schema, kind = 'draft', compact) {
    check()
    if (running) throw new BudgetError('Предыдущий вызов модели ещё не завершён.')
    if (totals.calls >= maxCalls) throw new BudgetError('Исчерпан общий лимит вызовов модели для задания.')
    const requested = limit ?? 4096
    const powerLimit = power.limit ?? 4096
    if (!valid(requested) || !valid(powerLimit)) throw new BudgetError(tokenFailure)
    const ceiling = Math.min(requested, powerLimit, maxOutput - totals.output)
    if (ceiling <= 0) throw new BudgetError(tokenFailure)
    running = true
    try {
      let allowed = ceiling
      if (admit) {
        allowed = await admit(
          Object.freeze({
            calls: totals.calls,
            output: totals.output,
            max_calls: maxCalls,
            max_output: maxOutput,
            requested,
            power_limit: powerLimit,
          }),
        )
        check()
        if (!valid(allowed) || !allowed || allowed > ceiling || (power.limit ?? 4096) !== powerLimit)
          throw new BudgetError('Получен недопустимый лимит вызова модели.')
      }
      const fit =
        reserve && compact
          ? (rows, capacity, requested, count, signal) =>
              reserve(rows, capacity, requested, count, signal, compact)
          : reserve
      return await run(messages, onChunk, allowed, schema, kind, fit)
    } finally {
      running = false
    }
  }
  const parallelReview = !['eco', 'balanced'].includes(power.mode)
  // One exclusive phase, even when the two read-only requests overlap.
  // Reserve both slots before launching either. Keep the lock until both
  // settle, including provider cleanup on cancellation or malformed output.
  async function review(admit, prepare, concurrent, reserve) {
    check()
    if (running) throw new BudgetError('Предыдущий вызов модели ещё не завершён.')
    running = true
    try {
      const powerLimit = power.limit ?? 4096
      const parallel = concurrent === true && parallelReview
      const probe = Object.freeze({
        calls: totals.calls,
        output: totals.output,
        max_calls: maxCalls,
        max_output: maxOutput,
        power_limit: powerLimit,
      })
      const { limit, jobs } = await prepare(probe, parallel)
      check()
      if (
        !valid(limit) ||
        limit < 24 ||
        limit > 96 ||
        !valid(powerLimit) ||
        limit > powerLimit ||
        (power.limit ?? 4096) !== powerLimit ||
        totals.calls + 2 > maxCalls ||
        totals.output + limit * 2 > maxOutput ||
        !Array.isArray(jobs) ||
        jobs.length !== 2
      )
        throw new BudgetError('Недостаточно ресурсов для двух проверок правки.')
      // Register both slots in order with the parent phase. Neither has
      // consumed output yet. Both ceilings already fit their combined share.
      for (let offset = 0; offset < 2; offset++) {
        const allowed = await admit(
          Object.freeze({ ...probe, calls: probe.calls + offset, requested: limit }),
        )
        check()
        if (allowed !== limit) throw new BudgetError('Ядро не подтвердило лимит проверки.')
      }
      const stop = new AbortController()
      const child = AbortSignal.any([signal, stop.signal])
      const runOne = async ({ messages, schema, decode }) => {
        let raw = ''
        try {
          check()
          child.throwIfAborted()
          if (totals.output + limit > maxOutput) throw new BudgetError(tokenFailure)
          const response = await run(
            messages,
            (text) => {
              raw += text
              if (raw.length > 256) throw new BudgetError('Слишком длинный ответ при проверке правки.')
            },
            limit,
            schema,
            'review',
            reserve,
            child,
            parallel,
          )
          child.throwIfAborted()
          if (response.finishReason !== 'stop') throw new BudgetError('Проверка правки прервалась.')
          return decode(raw)
        } catch (error) {
          stop.abort(error)
          throw error
        }
      }
      if (!parallel) return [await runOne(jobs[0]), await runOne(jobs[1])]
      const settled = await Promise.allSettled(jobs.map(runOne))
      check()
      if (stop.signal.aborted) throw stop.signal.reason
      return settled.map((response) => response.value)
    } finally {
      running = false
    }
  }
  async function run(messages, onChunk, allowed, schema, kind, reserve, active = signal, overlap = false) {
    totals.calls++
    if (kind !== 'route' && kind !== 'review') totals.parts++
    if (kind === 'repair') totals.repairs++
    let bound = allowed,
      bytes = 0,
      latest,
      response
    const meter = {
      power,
      bindModel,
      ...(reserve ? { reserve } : {}),
      context(context) {
        if (valid(context?.limit)) bound = Math.min(bound, context.limit)
        latest = context
        if (!active.aborted && !overlap) {
          emit({ context })
          report(context)
        }
      },
      report(meter) {
        if (!active.aborted && !overlap) emit({ meter })
      },
    }
    const chunk = (text) => {
      check()
      active.throwIfAborted()
      bytes += Buffer.byteLength(text)
      onChunk(text)
    }
    let usage
    try {
      response = await generate(model, messages, active, chunk, allowed, meter, schema)
    } finally {
      const consumed = consumption(response, latest, bytes, messages)
      usage = consumed.usage
      overrun ||= consumed.exact !== undefined && consumed.exact > bound
      totals.input += usage.input
      totals.output += usage.output
      totals.estimated ||= usage.estimated
      // Overlapping system power samples cannot be added together.
      if (!overlap && response?.energy) points.push(response.energy)
      report()
    }
    check()
    const finishReason = response?.finishReason ?? 'stop'
    if (finishReason !== 'stop' && finishReason !== 'length')
      throw new BudgetError('Модель прервала генерацию. Проверьте её настройки.')
    return { ...response, finishReason, usage }
  }
  const work = Object.freeze({
    signal,
    check,
    parallelReview,
    generate: invoke.bind(null, undefined, undefined),
    // Admission belongs to one active phase. The owner retains the original
    // work between reviews, including its counters, deadline and call lock.
    withAdmission(admit, reserve) {
      if (typeof admit !== 'function') throw new TypeError('admit')
      if (reserve !== undefined && typeof reserve !== 'function') throw new TypeError('reserve')
      return Object.freeze({
        ...work,
        generate: invoke.bind(null, admit, reserve),
        review: review.bind(null, admit),
      })
    },
    snapshot,
    report,
    energy: () => aggregate(points, totals.calls),
  })
  return work
}
