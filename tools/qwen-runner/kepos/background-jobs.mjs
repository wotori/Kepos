import { isDeepStrictEqual } from 'node:util'
import { actionIntent } from './action-intent.mjs'
import { recoverJobs, resolveJob, scheduleJob } from './core-jobs.mjs'
import { budget } from './power.mjs'
import { replySettings } from './prompt.mjs'
import { isExecution, validTurn } from './turn-protocol.mjs'
import { jobLifetime as lifetime, jobCapacity as capacity } from './task-store.mjs'

// A background submission grants one attempt through the same admission path
// as /turn. The HTTP connection is only a reader. No persisted row grants
// permission to start a model, open a workspace, or repeat a publication.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const active = (job) => ['queued', 'running', 'paused'].includes(job.state)
const sameBranch = (a, b) =>
  a.branch === b.branch && (a.id && b.id ? a.id === b.id : !!a.group && a.group === b.group)
const problem = (status, error) => ({ status, body: { error } })
const ok = (body) => ({ status: 200, body })
const invalid = problem(400, 'Проверьте параметры фонового задания.')
const unavailable = problem(503, 'Журнал заданий недоступен. Проверьте историю и перезапустите Kepos.')
const changed = 'История ветки изменилась. Проверьте её перед продолжением.'
const dependency = 'Версия файла из предыдущего задания недоступна. Снимите задание и заново выберите файл.'
const unknown = 'Результат неизвестен. Сверьте историю и файлы перед повтором.'
const interrupted = 'После перезапуска подтвердите задание заново.'
const afterFailure = 'Предыдущее задание остановлено. Проверьте результат перед продолжением.'
const fields = {
  list: [],
  submit: ['request', 'group', 'dependsOn'],
  events: ['requestId', 'after'],
  cancel: ['requestId'],
  resume: ['requestId', 'confirm'],
  remove: ['requestId'],
}

function valid(request) {
  if (!validTurn(request)) return false
  try {
    budget(request.power)
    replySettings(request.question, request.replyLength)
    return true
  } catch {
    return false
  }
}

function summary(job) {
  const {
    requestId,
    id,
    branch,
    group,
    state,
    createdAt,
    updatedAt,
    seq,
    turn,
    execution,
    message,
    dependsOn,
    request,
  } = job
  return {
    requestId,
    id,
    branch,
    group,
    state,
    createdAt,
    updatedAt,
    seq,
    turn,
    execution,
    message,
    dependsOn,
    question: request.question,
    model: request.model,
    mode: request.selection.mode,
  }
}

// Keep only lifecycle markers in SQLite. An event cursor may have a gap
// after eviction or a restart. In that case callers fetch the current job
// snapshot and, for a saved turn, read the answer from history.
function append(job, event, durable = false) {
  const item = { ...event, seq: ++job.seq }
  job.events.push(item)
  if (job.events.length > 128) job.events.shift()
  if (durable) {
    job.log.push(item)
    if (job.log.length > 16) job.log.shift()
  }
}

function replay(job, after) {
  if (!Number.isSafeInteger(after) || after < 0) return invalid
  const rest = job.events.filter((e) => e.seq > after)
  const reset = job.seq - after !== rest.length
  const events = (reset ? job.events : rest).map((e) => ({ ...e, requestId: job.requestId }))
  return ok({ job: summary(job), events, reset })
}

function localDecision({ receipt, pending, ambiguous, aborted, status, error }) {
  if (receipt) return 'receipt'
  if (pending || ambiguous) return 'unknown'
  if (aborted) return 'cancel'
  if (status === 409 || status === 412) return 'pause'
  return !error && !status ? 'unknown' : 'fail'
}

/**
 * One scheduler per local server. store is synchronous, backed by the same
 * repository as chats. recorded(requestId) reads the receipt committed
 * with the turn, closing the crash window before the final queue update.
 * Volatile file references and progress events never enter store.save.
 */
export function backgroundJobs({ runtime, chats, store, now = Date.now, rust = false }) {
  const jobs = new Map()
  const lifecycle = new AbortController()
  const restored = new WeakSet()
  const savedSeq = new WeakMap()
  let running,
    timer,
    selecting = false,
    stopped = false,
    fault = false,
    order = 0

  function forget(job) {
    if (jobs.get(job.requestId) !== job) return
    jobs.delete(job.requestId)
    if (running?.job === job) running.control.abort()
  }
  function halt() {
    fault = true
    clearTimeout(timer)
    running?.control.abort()
  }

  function save(job, insert = false) {
    if (stopped || fault || jobs.get(job.requestId) !== job) return false
    const { events, output, ...record } = job
    // No upsert after admission. Another owner process may already have
    // removed this job and its conversation while the model was running.
    if (insert) {
      if (store.enqueue) {
        if (!store.enqueue(record)) {
          forget(job)
          return false
        }
      } else store.save(record)
    } else if (!store.update(record)) {
      forget(job)
      return false
    }
    savedSeq.set(job, job.seq)
    return true
  }
  function status(job, state, message, insert = false) {
    // Admission may still be awaiting the slot. Invalidate that attempt
    // even if the user resumes this job before the old callback returns.
    if (job === running?.job && job.state === 'queued' && state !== 'running') running.control.abort()
    job.state = state
    job.message = message
    job.updatedAt = now()
    append(job, { type: 'status', state, message }, true)
    return save(job, insert)
  }
  function waiting(job) {
    return [...jobs.values()].filter((row) => sameBranch(job, row) && row.order > job.order && active(row))
  }
  function settle(job, state, message) {
    if (status(job, state, message) && state !== 'completed') {
      for (const row of waiting(job)) if (row.state === 'queued') status(row, 'paused', afterFailure)
    }
  }

  function read(job) {
    if (!job.id) return []
    return chats.edit('/read', { id: job.id, branch: job.branch }).turns.map((turn) => turn.id)
  }
  function current(job) {
    try {
      if (store.matchesPath) return store.matchesPath(job.id, job.branch, job.path)
      return isDeepStrictEqual(read(job), job.path)
    } catch {
      return false
    }
  }
  function sync() {
    const expiry = now() - lifetime
    for (const job of jobs.values()) {
      if (!store.has(job.requestId)) forget(job)
      else if (running?.job !== job && job.updatedAt <= expiry) {
        store.remove(job.requestId)
        forget(job)
      } else if (running?.job === job && savedSeq.get(job) !== job.seq) {
        // Checkpoint the cursor before a reader can observe it, without
        // storing token deltas or doing a SQLite write for every token.
        // An interrupted session must never reuse an observed sequence ID.
        if (store.checkpoint(job.requestId, job.seq)) savedSeq.set(job, job.seq)
        else forget(job)
      }
    }
  }

  function receipt(job, result) {
    const { id, branch, turn, execution, activeFile } = result
    if (
      !id ||
      !turn ||
      branch !== job.branch ||
      (job.id && id !== job.id) ||
      !isExecution(execution) ||
      execution.mode !== job.request.selection.mode
    )
      return settle(job, 'unknown', unknown)
    job.id = id
    job.turn = turn
    job.execution = execution
    if (execution.outcome === 'completed' && activeFile && ['create', 'edit'].includes(execution.operation))
      job.output = { name: activeFile.name, version: activeFile.version }
    append(job, { type: 'result', id, turn, branch, execution }, true)
    // Only the committed turn extends the expected history. Do not silently
    // rebase queued requests on a conversation changed in another client.
    for (const next of waiting(job)) {
      next.id = id
      if (isDeepStrictEqual(job.path, next.path)) next.path = [...job.path, turn]
      save(next)
    }
    settle(job, execution.outcome)
  }

  function recover() {
    for (const record of store.list().sort((a, b) => a.order - b.order)) {
      const job = { ...record, events: [...record.log], output: undefined }
      if (!valid(job.request) || job.request.requestId !== job.requestId || !Number.isSafeInteger(job.order))
        throw Error('job')
      order = Math.max(order, job.order)
      restored.add(job)
      jobs.set(job.requestId, job)
    }
    sync()
    // Take all evidence before resolving the first job. A failed predecessor
    // may pause its followers, but cannot erase their own pending writes.
    const records = [...jobs.values()].filter((job) => ['running', 'unknown', 'queued'].includes(job.state))
    const rows = records.map(({ state, requestId }) => ({
      state,
      receipt: !!store.recorded(requestId),
      pending: store.pending(requestId),
    }))
    function apply(actions) {
      if (stopped || fault) return
      for (const [i, job] of records.entries()) {
        if (!store.has(job.requestId)) {
          forget(job)
          continue
        }
        const saved = store.recorded(job.requestId)
        if (saved) receipt(job, saved)
        else if (
          actions[i] === 'receipt' ||
          actions[i] === 'unknown' ||
          (job.state !== 'unknown' && store.pending(job.requestId))
        )
          settle(job, 'unknown', unknown)
        else if (actions[i] === 'pause' && job.state === 'queued') status(job, 'paused', interrupted)
      }
    }
    if (rust && rows.length) return recoverJobs(rows, lifecycle.signal).then(apply)
    apply(
      rows.map(({ state, receipt, pending }) => {
        if (receipt) return 'receipt'
        if (state === 'running' || (state === 'queued' && pending)) return 'unknown'
        return state === 'queued' ? 'pause' : 'keep'
      }),
    )
  }

  function submit({ request, group, dependsOn }, expected) {
    if (
      !valid(request) ||
      (group !== undefined && (typeof group !== 'string' || !uuid.test(group))) ||
      (dependsOn !== undefined && (typeof dependsOn !== 'string' || !uuid.test(dependsOn)))
    )
      return invalid
    const { requestId, branch, selection } = request
    group ??= request.id ? undefined : requestId
    const duplicate = jobs.get(requestId)
    if (duplicate) {
      if (
        !isDeepStrictEqual(duplicate.request, request) ||
        duplicate.group !== group ||
        duplicate.explicit !== dependsOn
      )
        return problem(409, 'Этот номер задания уже занят.')
      return ok({ job: summary(duplicate) })
    }
    if (store.recorded(requestId)) return problem(409, 'Ответ уже сохранён в истории.')
    if (jobs.size >= capacity) return problem(429, 'Удалите завершённые задания из журнала.')
    const grouped = group && [...jobs.values()].find((row) => row.group === group)
    if (
      grouped &&
      (grouped.branch !== branch ||
        (request.id && request.id !== grouped.id) ||
        (!request.id && request.project !== grouped.request.project))
    )
      return invalid
    const id = request.id || grouped?.id || ''
    const job = {
      requestId,
      id,
      branch,
      group,
      request: structuredClone(request),
      createdAt: now(),
      order: ++order,
      seq: 0,
      log: [],
      events: [],
      explicit: dependsOn,
    }
    try {
      // Only a private host adapter can supply this guard. Rust checks it
      // in the insert transaction without materializing message bodies.
      if (expected !== undefined && !store.enqueue) return invalid
      job.path = expected ?? read(job)
    } catch {
      return problem(409, changed)
    }
    const prior = [...jobs.values()].filter((row) => sameBranch(row, job))
    const intent = selection.mode === 'agent' && actionIntent(request.question)
    const usesFile = ['edit', 'run'].includes(intent?.operation)
    if (dependsOn && (!usesFile || selection.target)) return invalid
    if (usesFile && !selection.target) {
      const before = prior.reverse().find((row) => {
        if (row.request.selection.mode !== 'agent') return false
        if (dependsOn && row.requestId !== dependsOn) return false
        if (!dependsOn && !active(row)) return false
        const plan = actionIntent(row.request.question)
        return (
          ['create', 'edit'].includes(plan?.operation) &&
          (!intent.name ||
            intent.name === (row.output?.name || plan.name || row.request.selection.target?.name))
        )
      })
      if (dependsOn && !before) return invalid
      if (before) job.dependsOn = before.requestId
    }
    const blocked = prior.some((row) => row.state === 'paused' || row.state === 'unknown')
    jobs.set(requestId, job)
    if (!status(job, blocked ? 'paused' : 'queued', blocked ? afterFailure : undefined, true))
      return problem(409, changed)
    wake()
    return ok({ job: summary(job) })
  }

  // An old permission is process-local. Only a fresh predecessor receipt
  // can give a restored edit a file again.
  function needsReselection(job) {
    const { selection, question } = job.request
    return (
      restored.has(job) &&
      selection.mode === 'agent' &&
      (!!selection.target || ['edit', 'run'].includes(actionIntent(question)?.operation))
    )
  }

  function scheduleRows(snapshot) {
    const indices = new Map(snapshot.map((job, i) => [job.requestId, i]))
    return snapshot.map((job, i) => {
      const { state, dependsOn } = job
      let source = { kind: 'none' }
      if (state === 'queued' && dependsOn) {
        const index = indices.get(dependsOn)
        source =
          index < i && sameBranch(snapshot[index], job) ? { kind: 'previous', index } : { kind: 'stale' }
      } else if (state === 'queued' && needsReselection(job)) source = { kind: 'stale' }
      return { state, source, output: !!job.output }
    })
  }

  // A dependent edit can only use the exact version returned by the
  // selected predecessor in this process, never an inferred path on disk.
  function requestFor(job) {
    const data = { ...job.request, id: job.id }
    if (job.id) delete data.project
    if (job.dependsOn) {
      const previous = jobs.get(job.dependsOn)
      if (!previous?.output || previous.state !== 'completed' || !sameBranch(previous, job)) return
      data.selection = { ...data.selection, target: previous.output }
    } else if (needsReselection(job)) return
    return data
  }

  function wake(delay = 0) {
    if (
      selecting ||
      running ||
      timer ||
      stopped ||
      fault ||
      ![...jobs.values()].some((j) => j.state === 'queued')
    )
      return
    timer = setTimeout(() => {
      timer = undefined
      void pump().catch(halt)
    }, delay)
    timer.unref()
  }

  async function pump() {
    sync()
    const snapshot = [...jobs.values()]
    const queued = (row) => row.state === 'queued'
    if (selecting || running || stopped || fault || !snapshot.some(queued)) return
    if (runtime.occupied()) return wake(250)

    let job
    if (rust) {
      selecting = true
      let choice
      try {
        choice = await scheduleJob(scheduleRows(snapshot), lifecycle.signal)
      } finally {
        selecting = false
      }
      // The process boundary yields control to HTTP, SQLite and foreground
      // users. A choice is a proposal, never a lock on a branch or GPU.
      if (stopped || fault) return
      sync()
      job = snapshot[choice.index]
      if (job !== [...jobs.values()].find(queued)) return wake()
      if (runtime.occupied()) return wake(250)
      if (choice.type === 'pause_dependency') {
        settle(job, 'paused', dependency)
        return wake()
      }
      if (choice.previous !== null && jobs.get(job.dependsOn) !== snapshot[choice.previous]) return wake()
    } else job = snapshot.find(queued)

    const canStart = () =>
      !stopped && !fault && jobs.get(job.requestId) === job && store.has(job.requestId) && current(job)
    const request = requestFor(job)
    if (!request || !canStart()) {
      settle(job, 'paused', request ? changed : dependency)
      return wake()
    }
    const control = new AbortController()
    running = { job, control }
    let delay = 0
    // Keep an externally blocked job queued on disk. A cancellation or a
    // changed head during admission must never start stale work.
    const admit = () =>
      !control.signal.aborted &&
      !stopped &&
      !fault &&
      job === [...jobs.values()].find(queued) &&
      status(job, 'running')
    let result, error, response
    function emit(event) {
      if (stopped || fault || jobs.get(job.requestId) !== job || result || error) return
      if (event.type === 'result') result = event
      else if (event.type === 'error') error = event
      else if (['stage', 'context', 'budget', 'meter', 'characters', 'delta'].includes(event.type)) {
        const { requestId, seq, ...progress } = event
        append(job, progress)
      }
    }
    try {
      if (!runtime.queueTurn && !status(job, 'running')) return
      try {
        response = runtime.queueTurn
          ? await runtime.queueTurn(request, control.signal, () => emit, canStart, admit, job.path)
          : await runtime.foreground('/turn', request, control.signal, () => emit, canStart)
      } catch {
        error = { error: 'Задание прервано. Проверьте историю перед повтором.' }
      }
      if (stopped || fault || jobs.get(job.requestId) !== job) return
      if (!store.has(job.requestId)) return forget(job)
      if (control.signal.aborted && job.state !== 'running') return
      if (job.state === 'queued' && (response?.slotBusy || response?.deferred)) {
        delay = response.slotBusy ? 250 : 0
        return
      }
      const saved = store.recorded(job.requestId)
      const facts = {
        receipt: !!saved,
        pending: store.pending(job.requestId),
        ambiguous: error?.code === 'outcome_unknown' || (!!result && !saved),
        aborted: control.signal.aborted,
        error: !!error,
        status: response?.status ?? 0,
      }
      // Cancelling inference cannot cancel reconciliation of a possible
      // write. Only host shutdown aborts the decision itself.
      const action = rust ? await resolveJob(facts, lifecycle.signal) : localDecision(facts)
      if (stopped || fault || jobs.get(job.requestId) !== job) return
      if (!store.has(job.requestId)) return forget(job)
      const confirmed = rust ? store.recorded(job.requestId) : saved
      if (confirmed) {
        // A live capability never comes from disk or an unmatched event.
        const same =
          result?.id === confirmed.id &&
          result?.turn === confirmed.turn &&
          result?.branch === confirmed.branch &&
          isDeepStrictEqual(result?.execution, confirmed.execution)
        return receipt(job, same ? result : confirmed)
      }
      if (action === 'receipt' || action === 'unknown' || store.pending(job.requestId))
        return settle(job, 'unknown', unknown)
      if (control.signal.aborted || action === 'cancel') return settle(job, 'cancelled', 'Задание отменено.')
      if (action === 'pause') {
        const reason =
          facts.status === 412 ? 'Другая модель уже в памяти. Проверьте настройки загрузки.' : changed
        return settle(job, 'paused', response?.error || reason)
      }
      const message =
        error?.error || response?.error || 'Не удалось выполнить задание. Проверьте модель и ветку.'
      append(job, { type: 'error', error: message })
      settle(job, 'failed', message)
    } finally {
      running = undefined
      wake(delay)
    }
  }

  function handle(data, expected) {
    sync()
    const action = data?.action
    if (
      typeof action !== 'string' ||
      !Object.hasOwn(fields, action) ||
      Object.keys(data).some((key) => key !== 'action' && !fields[action].includes(key))
    )
      return invalid
    if (action === 'list') return ok({ jobs: [...jobs.values()].map(summary) })
    if (action === 'submit') return submit(data, expected)
    if (typeof data.requestId !== 'string' || !uuid.test(data.requestId)) return invalid
    const job = jobs.get(data.requestId)
    if (!job) return problem(404, 'Задание не найдено.')
    switch (action) {
      case 'events':
        return replay(job, data.after ?? 0)
      case 'cancel': {
        if (job === running?.job && job.state === 'running') {
          running.control.abort()
        } else if (active(job)) settle(job, 'cancelled', 'Задание отменено.')
        break
      }
      case 'resume': {
        if (data.confirm !== true) return invalid
        if (job.state !== 'paused') return problem(409, 'Возобновить можно только приостановленное задание.')
        if (
          [...jobs.values()].some(
            (row) =>
              sameBranch(row, job) &&
              (row.state === 'unknown' || (row.order < job.order && row.state === 'paused')),
          )
        )
          return problem(409, 'Сначала проверьте предыдущие задания ветки.')
        if (!requestFor(job)) return problem(409, dependency)
        try {
          job.path = read(job)
        } catch {
          return problem(409, changed)
        }
        if (!status(job, 'queued')) return problem(404, 'Задание не найдено.')
        wake()
        break
      }
      case 'remove': {
        if (active(job)) return problem(409, 'Сначала отмените задание.')
        if (waiting(job).some((row) => row.dependsOn === job.requestId))
          return problem(409, 'Сначала снимите зависимые задания.')
        store.remove(job.requestId)
        forget(job)
        return ok({})
      }
    }
    return ok({ job: summary(job) })
  }

  function prune(id, view) {
    if (stopped || fault) return
    try {
      const branches = new Set(view.deleted ? [] : ['root', ...view.branches.map((b) => b.id)])
      const turns = new Set(view.turns?.map((turn) => turn.id))
      for (const row of jobs.values()) {
        if (row.id !== id) continue
        if (!branches.has(row.branch) || (row.turn && row.branch === view.branch && !turns.has(row.turn))) {
          store.remove(row.requestId)
          forget(row)
        } else if (row.branch === view.branch && row.path.some((t) => !turns.has(t))) {
          if (row.state === 'queued') status(row, 'paused', changed)
          else if (row === running?.job) running.control.abort()
        }
      }
    } catch {
      halt()
    }
  }

  let ready,
    restoring = false
  try {
    const pending = recover()
    if (pending) {
      restoring = true
      ready = pending.catch(halt).finally(() => {
        restoring = false
      })
    }
  } catch {
    halt()
  }
  const gc = setInterval(
    () => {
      if (stopped || fault) return
      try {
        sync()
      } catch {
        halt()
      }
    },
    60 * 60 * 1000,
  )
  gc.unref()
  return {
    ready,
    request(data, expected) {
      if (stopped || fault || restoring) return unavailable
      try {
        return handle(data, expected)
      } catch {
        halt()
        return unavailable
      }
    },
    prune,
    busy: () => !stopped && !fault && !!(running || [...jobs.values()].some((j) => j.state === 'queued')),
    stop() {
      if (stopped) return
      // Only synchronous work may touch the journal from this point on.
      // Running rows are reconciled on the next boot. Never infer failure
      // or success from the absence of a live browser.
      stopped = true
      lifecycle.abort()
      clearInterval(gc)
      clearTimeout(timer)
      running?.control.abort()
    },
  }
}
