import { ownerCredentials, ekzaTransport } from './access'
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
      if (path === '/projects' && response.status === 400) {
        const info = await response.json().catch(() => null)
        if (info?.error) throw new RequestError(response.status, info.error)
      }
      throw new RequestError(response.status, errors[response.status] ?? 'Не удалось выполнить запрос.')
    }
    return response
  }
}

export type Receipt = { energy?: Energy; id: string; turn?: string }
export async function readAnswer(
  response: Response,
  onChunk: (text: string) => void,
  onMeter?: (meter: Energy) => void,
) {
  const interrupted = 'Ответ прерван.'
  if (!response.body) throw Error(interrupted)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let rest = '',
    answer = '',
    saved: Receipt | undefined
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (rest + value).split('\n')
      rest = lines.pop()!
      for (const line of lines) {
        const event = JSON.parse(line)
        if (event.error) throw Error(event.error)
        if (event.meter) onMeter?.(event.meter)
        if (typeof event.id === 'string') saved = event
        if (typeof event.text === 'string') {
          answer += event.text
          onChunk(event.text)
        }
      }
    }
    if (!saved || rest) throw Error(interrupted)
    return { answer, saved }
  } finally {
    void reader.cancel().catch(() => {})
  }
}
