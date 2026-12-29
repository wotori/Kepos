// The session pins the writing profile and renders the instruction per part.
// Only this host combines it with private request data and chat history.
import { isDeepStrictEqual } from 'node:util'
import { withCore, CoreTransportError } from '../core-transport.mjs'
import { compactDraft, draftContent } from './compact.mjs'

export class GenerationError extends Error {}

const errors = new Map([
  ['part_limit', 'Лимит частей исчерпан. Увеличьте лимит ответа или разделите задачу.'],
  ['incomplete_line', 'Модель не завершила строку. Увеличьте лимит ответа.'],
  ['file_too_large', 'Размер файла превысил 16 384 символа.'],
  ['no_progress', 'Модель повторила готовый фрагмент вместо продолжения.'],
  ['invalid_output', 'Модель не вернула корректный файл.'],
  ['check_failed', 'Проверка не прошла.'],
  ['check_unavailable', 'Изолированная проверка недоступна.'],
  ['step_limit', 'Исчерпан лимит обращений к модели.'],
])

function draftStyle(task) {
  if (task.traceback) return 'traceback'
  if (task.interactive) return task.probe ? 'game_probe' : 'game'
  return /(?:^|\s)(?:curses|сгкыуы)(?!\p{L})/iu.test(task.request) ? 'terminal' : 'general'
}

export async function rustGenerate(ctx, task, validate) {
  const { signal, budget, stage, ask, agent } = ctx
  const purpose = validate ? ctx.intent.operation : 'member'
  const maxRepairs = purpose === 'member' ? 0 : task.maxRepairs
  const profile = agent.draftProfile ?? 'classic-v1'
  return withCore(signal, async (request) => {
    let state = await request({
      type: 'generate_guided',
      profile,
      style: draftStyle(task),
      diagnostic: !!task.diagnostic,
      purpose,
      strategy: agent.strategy,
      max_repairs: maxRepairs,
    })
    let source = task.source ?? undefined
    let diagnostic = task.diagnostic
    let previousAttempt = 0,
      previousPart = 0
    for (;;) {
      budget.check()
      if (state.type === 'failed')
        throw new GenerationError(errors.get(state.code) ?? 'Ядро отклонило генерацию файла.')
      const { attempt, part, checkpoint, invalid, guide } = state
      const next = attempt === previousAttempt ? previousPart + 1 : 1
      if (
        state.type !== 'draft' ||
        guide?.profile !== profile ||
        typeof guide.instruction !== 'string' ||
        !guide.instruction ||
        guide.include_history !== (part === 1) ||
        guide.request_last !== (profile === 'compact-v1') ||
        !isDeepStrictEqual(guide.properties, { source: { type: 'string' } }) ||
        (attempt !== previousAttempt && attempt !== previousAttempt + 1) ||
        attempt > maxRepairs ||
        part !== next ||
        part > 4 ||
        Boolean(checkpoint) !== part > 1
      )
        throw new CoreTransportError()
      previousAttempt = attempt
      previousPart = part
      // A retry can itself fail before producing a checkable candidate.
      if (part === 1) ctx.checkStatus = undefined
      if (invalid) diagnostic = 'Нужен корректный JSON со строкой source.'
      const kind = checkpoint ? 'part' : diagnostic ? 'repair' : 'draft'
      const label = checkpoint
        ? 'Контекст сжат · часть ' + part + ' из 4'
        : diagnostic
          ? 'Исправляю' + (attempt ? ' · ' + attempt + ' из ' + maxRepairs : '')
          : 'Готовлю файл'
      stage('Rust · ' + label + ' · ' + task.name)
      const input = { request: task.request, file: task.name, source, traceback: task.traceback, diagnostic }
      const prompt = [
        { role: 'system', content: guide.instruction },
        ...(guide.include_history ? ctx.history : []),
        { role: 'user', content: draftContent(input, checkpoint, guide.request_last) },
      ]
      const { raw, truncated } = await ask(
        prompt,
        guide.properties,
        undefined,
        kind,
        compactDraft(request, input, state, () => stage('Rust · Сжимаю сводку файла · ' + task.name)),
      )
      state = await request({ type: 'submit', raw, truncated })
      if (state.type === 'draft' || state.type === 'failed') continue
      budget.check()
      if (typeof state.source !== 'string') throw new CoreTransportError()
      source = state.source
      if (purpose === 'member') {
        if (state.type !== 'assembled') throw new CoreTransportError()
        return { source }
      }
      if (state.type !== 'verify') throw new CoreTransportError()
      const result = await validate(source)
      const verdict =
        !result || result.status === 'ok' || result.status === 'running'
          ? 'passed'
          : result.status === 'unavailable'
            ? 'unavailable'
            : 'failed'
      state = await request({ type: 'inspected', verdict })
      if (verdict === 'failed') {
        if (attempt >= maxRepairs)
          throw new GenerationError(task.expected ? result.detail : errors.get('check_failed'))
        diagnostic = result.detail.slice(0, 240)
        continue
      }
      if (verdict === 'unavailable' && purpose !== 'create')
        throw new GenerationError(errors.get('check_unavailable'))
      if (state.type !== 'complete') throw new CoreTransportError()
      return { source, result, attempt }
    }
  })
}
