// The model can only propose a list. A second owner request authorizes
// exactly the displayed names, a third one commits a server-held preview.
// Preview tokens, source code and permissions never enter durable storage.
import { randomUUID } from 'node:crypto'
import { FileError } from './workspace.mjs'
import { planFileSet, prepareFileSet, validFileNames } from './file-set.mjs'
import { taskBudget, BudgetError } from './task-budget.mjs'
import { CoreTransportError } from './core-transport.mjs'
import { beginNative } from './core-history.mjs'
import { withTaskPolicy } from './core-task.mjs'
import { GenerationError } from './strategies/rust-generate.mjs'
import { validTurn } from './turn-protocol.mjs'
import { budget } from './power.mjs'

const fail = (status, error) => ({ status, error })
const expired = () => fail(409, 'План устарел. Откройте задачу заново.')
const fields = (data, keys) => Object.keys(data).every((key) => keys.includes(key))
const accepted = (body) => ({ status: 200, body })

export function fileReview({ chats, files, generate, shutdown, rust = false, reader }) {
  const previews = new Map()
  const progress = new Map()
  // The host serializes inference. Keep its abort handle while the preview
  // is outside the token map so that deletion also stops generation.
  let running
  const duplicate = (id) => chats.tasks.recorded(id) || chats.tasks.pending(id) || chats.tasks.has(id)
  const repeated = () => fail(409, 'Задача уже выполняется или завершена. Проверьте историю.')
  function drop(token) {
    const entry = previews.get(token)
    clearTimeout(entry?.timer)
    previews.delete(token)
    return entry
  }
  function keep(entry, wait) {
    const token = randomUUID()
    const timer = setTimeout(() => drop(token), wait)
    timer.unref()
    previews.set(token, { ...entry, timer, expires: Date.now() + wait })
    return token
  }
  function modelRequest(data) {
    if (data.action === 'plan') return data.request
    if (data.action === 'prepare') return previews.get(data.token)?.data
  }
  async function handle(input, disconnected) {
    const { action, token } = input
    let cancel
    const abort = () => cancel?.abort()
    disconnected.addEventListener('abort', abort, { once: true })
    try {
      if (action === 'progress') return accepted(progress.get(token) ?? {})
      if (action === 'plan') {
        const data = input.request
        if (
          !fields(input, ['action', 'request', 'names']) ||
          !validTurn(data) ||
          data.selection.mode !== 'agent' ||
          data.selection.target ||
          (input.names !== undefined && !validFileNames(input.names))
        )
          return fail(400, 'Проверьте список файлов и режим агента.')
        if (duplicate(data.requestId) || has(data.requestId)) return repeated()
        if (previews.size >= 8) return fail(409, 'Закройте предыдущие планы или дождитесь их истечения.')
        cancel = new AbortController()
        running = { data, cancel }
        const deadline = Date.now() + 300000
        const signal = AbortSignal.any([shutdown, cancel.signal])
        const job = rust ? await beginNative(chats, data, signal, reader) : chats.begin(data)
        const power = job.reply?.power ?? budget(data.power, job.maxTokens)
        const work = taskBudget({
          generate,
          model: data.model,
          power,
          signal,
          deadline,
        })
        const names =
          input.names ?? (await withTaskPolicy(rust, work, (budget) => planFileSet({ data, budget })))
        work.check()
        if (!validFileNames(names)) throw new FileError('Модель не предложила допустимый набор файлов.')
        return accepted({
          token: keep({ data, job, work, power, deadline, cancel }, 300000),
          names,
          usage: work.snapshot(),
        })
      }
      const entry = previews.get(token)
      if (!entry || entry.expires < Date.now()) return expired()
      if (action === 'discard') {
        drop(token)
        entry.cancel.abort()
        return accepted({})
      }
      if (input.confirm !== true) return fail(400, 'Подтвердите выбранные файлы.')
      const { data, job, work, power, deadline, staged } = entry
      if (action === 'prepare' && !staged && fields(input, ['action', 'token', 'confirm', 'names'])) {
        if (!validFileNames(input.names)) return fail(400, 'Выберите от двух до шести разных имён без путей.')
        drop(token)
        cancel = entry.cancel
        running = { data, cancel }
        if (duplicate(data.requestId)) return repeated()
        work.check()
        // Character counts refresh usage while the current stage stays visible.
        const report = ({ stage }) =>
          progress.set(token, { stage: stage ?? progress.get(token)?.stage, usage: work.snapshot() })
        const result = await prepareFileSet({
          data,
          names: input.names,
          files,
          rust,
          budget: work,
          signal: work.signal,
          emit: report,
          power,
          messages: job.messages,
          deadline,
        })
        work.check()
        const next = keep({ ...entry, staged: result }, 600000)
        return accepted({
          token: next,
          preview: result.preview,
          usage: work.snapshot(),
        })
      }
      if (action !== 'publish' || !staged || !fields(input, ['action', 'token', 'confirm'])) return expired()
      drop(token)
      disconnected.throwIfAborted()
      const rows = staged.preview.files
      const { requestId } = data
      const { destination } = job
      const execution = {
        mode: 'agent',
        outcome: 'completed',
        operation: 'files',
        check: 'skipped',
      }
      if (duplicate(requestId)) return repeated()
      chats.tasks.prepare(requestId, destination, rows)
      let published, saved
      try {
        saved = job.finish(
          (target) => {
            disconnected.throwIfAborted()
            shutdown.throwIfAborted()
            published = staged.publish(target)
            return (
              'Сохранено файлов · ' +
              published.length +
              '\n\n' +
              published.map((row) => '- `' + row.name + '`').join('\n') +
              '\n\n' +
              staged.preview.checks.join('\n') +
              '\n\nПрограмма не запускалась.'
            )
          },
          staged.energy,
          execution,
          requestId,
        )
      } catch (error) {
        if (published || error.code === 'outcome_unknown') {
          for (const { name } of rows) files.bind({ ...destination, name }, null)
          return fail(409, 'Результат записи неизвестен. Сверьте версии в разделе «Задачи».')
        }
        chats.tasks.forget(requestId)
        if (error instanceof FileError) throw error
        return fail(409, 'Беседа или файлы изменились. Проверьте их и подготовьте новый план.')
      }
      for (const row of published) files.bind({ ...destination, name: row.name }, saved.turn)
      return accepted({ ...saved, branch: data.branch, files: published })
    } catch (error) {
      return fail(
        400,
        error instanceof FileError ||
          error instanceof BudgetError ||
          error instanceof CoreTransportError ||
          error instanceof GenerationError
          ? error.message
          : error.message === 'context'
            ? 'Задача не помещается в контекст модели.'
            : 'Не удалось подготовить файлы. Проверьте доступность модели и уточните задание.',
      )
    } finally {
      if (cancel && running?.cancel === cancel) running = undefined
      if (action === 'prepare') progress.delete(token)
      disconnected.removeEventListener('abort', abort)
    }
  }
  function prune(id) {
    if (running && (!id || running.data.id === id)) running.cancel.abort()
    for (const [token, entry] of previews) if (!id || entry.data.id === id) drop(token).cancel.abort()
  }
  function has(requestId) {
    return (
      running?.data.requestId === requestId ||
      [...previews.values()].some((e) => e.data.requestId === requestId)
    )
  }
  return { handle, modelRequest, prune, has }
}
