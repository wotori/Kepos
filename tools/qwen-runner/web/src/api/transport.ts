import { tr, uiText } from '../i18n'
import { ownerCredentials, ekzaTransport } from './access'
import { isExecution, type Execution } from '../../../client/turn-protocol.mjs'
import type { ContextUsage, TaskUsage } from '../state/answer'
import type { Energy } from '../state/energy'
export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(uiText(message))
  }
}
export const describe = (error: unknown) =>
  error instanceof Error ? uiText(error.message) : tr('Операция не выполнена.')

export class InterruptedTurnError extends Error {
  constructor() {
    super(tr('Не удалось подтвердить результат. Проверьте историю перед повтором.'))
  }
}

export function transport(header: string, errors: Record<number, string>, offline: string) {
  return async (path: string, token: string, data: object = {}, signal?: AbortSignal) => {
    let response: Response
    try {
      const ekza = header === 'X-Session' ? ekzaTransport() : undefined
      response = ekza
        ? await ekza.request(path, data, signal)
        : await fetch(path, {
            method: 'POST',
            headers: { [header]: token, 'Content-Type': 'application/json' },
            credentials: header === 'X-Session' ? ownerCredentials() : 'omit',
            redirect: 'error',
            body: JSON.stringify(data),
            signal,
          })
    } catch {
      if (signal?.aborted) throw signal.reason
      if (path === '/turn') throw new InterruptedTurnError()
      throw new RequestError(0, offline)
    }
    if (!response.ok) {
      if (path === '/turn' && response.status >= 500) throw new InterruptedTurnError()
      if (path === '/art/stream' && response.status === 502) {
        const info = await response.json().catch(() => null)
        const issues = new Map([
          ['duplicate', tr('Карточка уже встречалась.')],
          ['format', tr('Неверный формат карточки.')],
          ['field', tr('Тема не прошла отбор.')],
          ['off_topic', tr('Ответ не соответствует вопросу.')],
          ['question', tr('Не подошёл следующий вопрос.')],
        ])
        throw new RequestError(502, issues.get(info?.cardIssue) ?? tr('Не удалось получить карточку.'))
      }
      const detailed =
        path === '/jobs' ||
        path === '/file-set' ||
        path === '/turn' ||
        ((path === '/projects' || path === '/send') && response.status === 400)
      const fileConflict =
        response.status === 409 && (path === '/files' || (path === '/send' && 'file' in data))
      if (detailed || fileConflict || (header === 'X-Session' && response.status === 400)) {
        const info = await response.json().catch(() => null)
        if (fileConflict && info?.code === 'file_exists')
          throw new RequestError(409, tr('Такой файл уже есть. Откройте его или выберите другое имя.'))
        if (fileConflict && info?.code === 'file_changed')
          throw new RequestError(
            409,
            tr('Файл изменился на диске. Откройте свежую версию и повторите запрос.'),
          )
        if (info?.code === 'outcome_unknown') throw new InterruptedTurnError()
        if ((detailed || info?.code === 'storage') && typeof info?.error === 'string' && info.error)
          throw new RequestError(response.status, info.error)
      }
      throw new RequestError(response.status, errors[response.status] ?? tr('Не удалось выполнить запрос.'))
    }
    return response
  }
}

export type Receipt = {
  execution?: Execution
  file?: import('./owner').DiskFile
  activeFile?: { name: string; version: string; command?: string }
  energy?: Energy
  id: string
  turn?: string
}
const interrupted = 'Ответ прерван.'
export async function* readEvents(response: Response, allowSingleJSON = false) {
  if (!response.body) throw Error(tr(interrupted))
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let rest = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (rest + value).split('\n')
      rest = lines.pop()!
      for (const line of lines) yield JSON.parse(line)
    }
    // Older hosts and cached reflections return a single JSON document.
    if (rest && !allowSingleJSON) throw Error(tr(interrupted))
    if (rest) yield JSON.parse(rest)
  } finally {
    void reader.cancel().catch(() => {})
  }
}

type ExpectedTurn = { requestId: string; branch: string; mode: Execution['mode'] }

// Only an ordered terminal receipt for this request can advance the queue.
// A malformed, truncated or disconnected response may have published a file.
async function* turnEvents(response: Response, expected: ExpectedTurn) {
  let seq = 0
  let terminal = false
  try {
    for await (const event of readEvents(response)) {
      if (terminal || event.requestId !== expected.requestId || event.seq !== ++seq)
        throw new InterruptedTurnError()
      if (event.type === 'result') {
        if (
          !event.id ||
          typeof event.id !== 'string' ||
          typeof event.turn !== 'string' ||
          !event.turn ||
          event.branch !== expected.branch ||
          !isExecution(event.execution) ||
          event.execution.mode !== expected.mode ||
          event.file !== undefined ||
          event.error !== undefined ||
          (event.activeFile !== undefined &&
            (expected.mode !== 'agent' ||
              event.execution.outcome !== 'completed' ||
              !event.activeFile?.name ||
              typeof event.activeFile.name !== 'string' ||
              typeof event.activeFile.version !== 'string'))
        )
          throw new InterruptedTurnError()
        terminal = true
      } else if (event.type === 'error') {
        if (
          event.code === 'outcome_unknown' ||
          typeof event.error !== 'string' ||
          !event.error ||
          event.id !== undefined
        )
          throw new InterruptedTurnError()
        terminal = true
      } else if (
        !['stage', 'plan', 'characters', 'context', 'budget', 'meter', 'thinking', 'delta'].includes(
          event.type,
        ) ||
        event.id !== undefined ||
        event.error !== undefined
      )
        throw new InterruptedTurnError()
      yield event
    }
    if (!terminal) throw new InterruptedTurnError()
  } catch {
    throw new InterruptedTurnError()
  }
}

export async function readAnswer(
  response: Response,
  onChunk: (text: string) => void,
  onMeter?: (meter: Energy) => void,
  progress?: {
    stage: (label: string) => void
    context?: (context: ContextUsage) => void
    budget?: (budget: TaskUsage) => void
    characters: (count: number) => void
    plan: (text: string) => void
    think: (chunk: string, truncated: boolean) => void
  },
  expected?: ExpectedTurn,
) {
  let answer = '',
    saved: Receipt | undefined
  for await (const event of expected ? turnEvents(response, expected) : readEvents(response)) {
    if (event.error) throw Error(uiText(event.error))
    if (typeof event.stage === 'string') progress?.stage(event.stage)
    const cost = event.budget
    if (
      cost &&
      typeof cost.estimated === 'boolean' &&
      cost.maxCalls > 0 &&
      cost.maxOutput > 0 &&
      [
        cost.calls,
        cost.maxCalls,
        cost.parts,
        cost.repairs,
        cost.elapsedMs,
        cost.input,
        cost.output,
        cost.maxOutput,
      ].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      progress?.budget?.(cost)
    const ctx = event.context
    if (
      ctx &&
      typeof ctx.estimated === 'boolean' &&
      ctx.capacity > 0 &&
      ctx.limit > 0 &&
      [ctx.input, ctx.output, ctx.capacity, ctx.limit, ctx.omitted].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      )
    ) {
      // Bad optional metadata must not hide a valid context meter.
      const { input, output, capacity, limit, omitted, estimated, recalled } = ctx
      const usage: ContextUsage = { input, output, capacity, limit, omitted, estimated }
      if (
        (!expected || event.type === 'context') &&
        Number.isSafeInteger(recalled) &&
        recalled >= 1 &&
        recalled <= Math.min(4, omitted)
      )
        usage.recalled = recalled
      progress?.context?.(usage)
    }
    if (typeof event.plan === 'string') progress?.plan(event.plan)
    if (Number.isSafeInteger(event.characters) && event.characters >= 0)
      progress?.characters(event.characters)
    if (typeof event.thinking === 'string') progress?.think(event.thinking, event.truncated === true)
    if (event.meter) onMeter?.(event.meter)
    if (typeof event.id === 'string') saved = event
    if (typeof event.text === 'string') {
      answer += event.text
      onChunk(event.text)
    }
  }
  if (!saved) throw Error(tr(interrupted))
  return { answer, saved }
}
