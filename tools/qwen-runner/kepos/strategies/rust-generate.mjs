// Rust owns attempts, assembly and continuation boundaries. The host supplies
// prompts, inference and verdicts. A file-set member can only return a draft.
import { withCore, CoreTransportError } from '../core-transport.mjs'
import { continuationPrompt } from './handoff.mjs'
import { compactDraft } from './compact.mjs'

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

export async function rustGenerate(ctx, task, makePrompt, validate) {
  const { signal, budget, stage, ask, agent } = ctx
  const purpose = validate ? ctx.intent.operation : 'member'
  const maxRepairs = purpose === 'member' ? 0 : task.maxRepairs
  return withCore(signal, async (request) => {
    let state = await request({
      type: 'generate',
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
      const { attempt, part, checkpoint, invalid } = state
      const next = attempt === previousAttempt ? previousPart + 1 : 1
      if (
        state.type !== 'draft' ||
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
      const {
        system,
        request: input,
        prompt,
      } = makePrompt(ctx, task, {
        source,
        diagnostic,
        instruction: diagnostic
          ? 'Исправь ошибку из diagnostic и сохрани назначение файла.'
          : 'Сохрани остальную функциональность.',
      })
      const { raw, truncated } = await ask(
        checkpoint ? continuationPrompt(system, input, checkpoint) : prompt,
        { source: { type: 'string' } },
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
        if (attempt >= maxRepairs) throw new GenerationError(errors.get('check_failed'))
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
