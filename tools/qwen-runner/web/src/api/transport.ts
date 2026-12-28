import { ownerCredentials, ekzaTransport } from './access'
import type { ContextUsage } from '../state/answer'
import type { Energy } from '../state/energy'
export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
export const describe = (error: unknown) =>
  error instanceof Error ? error.message : 'Операция не выполнена.'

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
      throw new RequestError(0, offline)
    }
    if (!response.ok) {
      if ((path === '/projects' || path === '/send') && response.status === 400) {
        const info = await response.json().catch(() => null)
        if (info?.error) throw new RequestError(response.status, info.error)
      }
      throw new RequestError(response.status, errors[response.status] ?? 'Не удалось выполнить запрос.')
    }
    return response
  }
}

export type Receipt = {
  file?: import('./owner').DiskFile
  activeFile?: { name: string; version: string; command?: string }
  energy?: Energy
  id: string
  turn?: string
}
const interrupted = 'Ответ прерван.'
export async function* readEvents(response: Response, allowSingleJSON = false) {
  if (!response.body) throw Error(interrupted)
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
    if (rest && !allowSingleJSON) throw Error(interrupted)
    if (rest) yield JSON.parse(rest)
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export async function readAnswer(
  response: Response,
  onChunk: (text: string) => void,
  onMeter?: (meter: Energy) => void,
  progress?: {
    stage: (label: string) => void
    context?: (context: ContextUsage) => void
    characters: (count: number) => void
    plan: (text: string) => void
    think: (chunk: string, truncated: boolean) => void
  },
) {
  let answer = '',
    saved: Receipt | undefined
  for await (const event of readEvents(response)) {
    if (event.error) throw Error(event.error)
    if (typeof event.stage === 'string') progress?.stage(event.stage)
    const ctx = event.context
    if (
      ctx &&
      typeof ctx.estimated === 'boolean' &&
      ctx.capacity > 0 &&
      ctx.limit > 0 &&
      [ctx.input, ctx.output, ctx.capacity, ctx.limit, ctx.omitted].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      )
    )
      progress?.context?.(ctx)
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
  if (!saved) throw Error(interrupted)
  return { answer, saved }
}
