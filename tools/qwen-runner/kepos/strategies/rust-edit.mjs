// The model can ask for a different view of the same snapshot or propose a
// literal substitution. Only this adapter constructs protocol control messages.
// The host still owns model budgets, validation, execution and publication.
import { withCore, editorCatalog, CoreTransportError } from '../core-transport.mjs'
import { compactEdit } from './compact.mjs'
import { beginChecklist } from './edit-checklist.mjs'
import { editMemory, planEdits, remainingEdits, validateTargets } from './edit-memory.mjs'
import { beginReview } from './edit-review.mjs'

export class EditError extends Error {}

// Hints affect only the initial viewport, never the action or destination.
// Send one explicitly named symbol, not the user's sentence or file name.
function namedSymbol(text) {
  const pattern =
    /(?:^|[^\p{L}\p{N}_])(?:метод(?:а|е|у|ом)?|функци[яию]|класс(?:а|е|у|ом)?|method|function|class)\s+[`"'«]?([\p{L}_][\p{L}\p{N}_]*)(?![\p{L}\p{N}_-]|\.[\p{L}_])/giu
  const names = new Set(Array.from(text.matchAll(pattern), (match) => match[1]))
  const [name] = names
  if (names.size === 1 && name.length <= 256) return name
}

// Only the installed worker supplies this document. It describes draft
// transformations and has no channel for paths, shell commands or approvals.
function editor(catalog, id = 'classic-v1') {
  const { input, skills } = catalog
  const fields = ['action', 'start', 'end', 'old', 'new']
  if (
    catalog.type !== 'skill_catalog' ||
    catalog.version !== 1 ||
    catalog.scope !== 'draft' ||
    input?.additionalProperties !== false ||
    !Array.isArray(input?.required) ||
    input.required.length !== fields.length ||
    !fields.every((key) => input.required.includes(key) && input.properties?.[key]) ||
    !Array.isArray(skills) ||
    !skills.length ||
    skills.length > 32 ||
    !Array.isArray(input.properties.action.enum) ||
    input.properties.action.enum.length !== skills.length ||
    !skills.every(
      (item, i) =>
        item?.id === input.properties.action.enum[i] &&
        item.version === 1 &&
        typeof item?.usage === 'string' &&
        ((item.access === 'read' && item.success === 'observe') ||
          (item.access === 'draft' && ['observe', 'verify'].includes(item.success)) ||
          (item.access === 'stop' && item.success === 'failed')),
    )
  )
    throw new CoreTransportError()
  const byId = new Map(skills.map((item) => [item.id, item]))
  if (byId.size !== skills.length) throw new CoreTransportError()
  const properties = Object.fromEntries(fields.map((key) => [key, input.properties[key]]))
  const profile = catalog.edit_profiles?.find((row) => row.id === id)
  if (!profile || typeof profile.instruction !== 'string' || typeof profile.request_last !== 'boolean')
    throw new CoreTransportError()
  return { byId, properties, instructions: profile.instruction, requestLast: profile.request_last }
}

const errors = new Map([
  ['stopped', 'Модель не смогла завершить точечную правку.'],
  ['invalid_skill', 'Модель вернула некорректный шаг редактирования.'],
  ['no_progress', 'Модель повторила шаг без изменений. Уточните место правки.'],
  ['invalid_draft', 'Правка оставила пустой файл или отменила все изменения.'],
  ['range_too_large', 'Строка не помещается в окно редактирования.'],
  ['invalid_range', 'Нет доступных строк для правки.'],
  ['check_failed', 'Проверка правки не прошла.'],
  ['step_limit', 'Достигнут предел шагов редактирования.'],
  ['skill_limit', 'Достигнут лимит вызовов навыка чтения.'],
  ['review_too_large', 'Слишком много изменений для проверки. Разбейте правку на части.'],
])

export async function rustEdit(ctx, task, validate) {
  const { signal, stage, ask, history, budget } = ctx
  return withCore(signal, async (request) => {
    const { source, traceback, maxRepairs, name, interactive } = task
    const catalog = await editorCatalog(request)
    const { byId, properties, instructions, requestLast } = editor(catalog, ctx.agent.editProfile)
    const review = await beginReview(request, ctx)
    const planned = ctx.agent.editProfile === 'plan-v1'
    const journal = planned || ctx.agent.editProfile === 'memory-v1' ? editMemory(maxRepairs) : undefined
    const targets = journal ? await planEdits(ctx, task, catalog.edit_planner) : []
    if (!targets) throw new EditError('Не удалось сверить список замен с запросом.')
    const checklist =
      planned && !targets.length ? await beginChecklist(ctx, task, catalog.checklist_planner) : undefined
    budget.check()
    let pending = targets
    const at = traceback?.frames.at(-1)?.line ?? task.failureLine
    const symbol =
      at === undefined && [...byId.values()].some((item) => item.limits) && namedSymbol(task.request)
    let state = await request(
      checklist
        ? checklist.start
        : targets.length
          ? { type: 'start_planned', targets, source, max_repairs: maxRepairs }
          : symbol
            ? { type: 'start_focused', symbol, source, max_repairs: maxRepairs }
            : { type: 'start', source, at: at ?? 1, max_repairs: maxRepairs },
    )
    let revision = 0,
      steps = 0,
      repairs = 0,
      diagnostic = task.diagnostic,
      kind = 'draft'
    if (state.type === 'focused') {
      const reader = byId.get(state.reader)
      if (!symbol || reader?.access !== 'read' || !reader.limits) throw new CoreTransportError()
      steps++
      state = { type: 'observe', revision, repairs, window: state.window, issue: null }
    }
    for (;;) {
      budget.check()
      if (state.type === 'failed') {
        throw new EditError(
          errors.get(state.code) ?? 'Ядро отклонило правку. Проверьте текущую версию файла.',
        )
      }
      if (state.type !== 'observe' || state.repairs !== repairs || state.revision !== revision)
        throw new CoreTransportError()
      const { window, issue } = state
      const report = (view, compact = false) =>
        stage(
          'Rust · ' +
            (checklist?.progress() ?? '') +
            (pending.length
              ? 'Замен выполнено · ' + (targets.length - pending.length) + ' из ' + targets.length + ' · '
              : '') +
            (compact ? 'Контекст сжат · ' : '') +
            (kind === 'repair' ? 'Исправляю · ' + repairs + ' из ' + maxRepairs + ' · ' : '') +
            'строки ' +
            view.start +
            '–' +
            view.end +
            ' из ' +
            view.lines +
            ' · правок ' +
            revision,
        )
      report(window)
      let memory
      if (journal && steps) {
        const reply = await request({ type: 'edit_memory', revision, steps, repairs })
        if (reply.type === 'failed' && reply.code === 'step_limit')
          throw new EditError(errors.get(reply.code))
        memory = journal.read(reply, { revision, steps, repairs, window })
      }
      const details = {
        file: name,
        interactive,
        traceback,
        revision,
        window,
        issue,
        diagnostic,
        ...(memory && { memory }),
        ...(pending.length && { pending }),
        ...checklist?.input(),
      }
      const inputs = requestLast
        ? { ...details, request: task.request }
        : { request: task.request, ...details }
      const step = await ask(
        [
          { role: 'system', content: instructions },
          ...history,
          { role: 'user', content: JSON.stringify(inputs) },
        ],
        properties,
        undefined,
        kind,
        compactEdit(request, inputs, steps, repairs, (view) => report(view, true)),
      )
      const skill = byId.get(step.action)
      if (!skill) throw new EditError(errors.get('invalid_skill'))
      budget.check()
      state = await request({ type: 'invoke', revision, call: step })
      steps++
      kind = 'part'
      if (state.type === 'failed') continue
      if (skill.access === 'stop') throw new CoreTransportError()
      if (state.type === 'observe' && state.issue) continue
      if (state.type === 'continue_edit' && skill.access === 'draft') {
        pending = remainingEdits(targets, state.pending)
        revision++
        journal.applied(revision, step)
        state = { ...state, type: 'observe', issue: null }
        continue
      }
      const assess = checklist && skill.success === 'verify'
      if (state.type !== (assess ? 'assess_goals' : skill.success)) throw new CoreTransportError()
      if (skill.access === 'draft') {
        pending = []
        revision++
        journal?.applied(revision, step)
        checklist?.applied(step)
      }
      if (assess) {
        state = await checklist.assess(request, state, revision)
        if (state.type === 'failed') continue
      }
      if (state.type === 'observe') continue
      if (state.type !== 'verify' || state.revision !== revision || state.source === source)
        throw new CoreTransportError()
      budget.check()
      const candidate = state.source
      validateTargets(candidate, targets)
      const issueFound = await review?.(revision)
      budget.check()
      const result = await validate(candidate, issueFound)
      if (result?.status === 'unavailable') throw new EditError('Изолированная проверка недоступна.')
      const passed = !result || result.status === 'ok' || result.status === 'running'
      diagnostic = passed ? undefined : result.detail.slice(0, 240)
      state = await request({
        type: 'checked',
        revision,
        passed,
        at: Number(diagnostic?.match(/^Строка (\d{1,8})\./)?.[1] ?? 0),
      })
      if (passed) {
        if (state.type !== 'complete' || state.revision !== revision) throw new CoreTransportError()
        return { source: candidate, result, attempt: repairs }
      }
      if (repairs >= maxRepairs)
        throw new EditError(issueFound ?? (task.expected ? result.detail : errors.get('check_failed')))
      // The next candidate hasn't been tested yet.
      journal?.failed(revision)
      checklist?.repair()
      ctx.checkStatus = undefined
      repairs++
      kind = 'repair'
    }
  })
}
