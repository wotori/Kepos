import { tr } from '../i18n'
import type { Energy, PowerMode } from '../state/energy'
import type { Model } from '../api/owner'

export const providers = {
  ollama: { name: 'Ollama', port: 11434 },
  airllm: { name: 'AirLLM · CPU', port: 8181 },
  studio: { name: 'LM Studio', port: 1234 },
  llama: { name: 'llama.cpp', port: 8080 },
}
export type Provider = keyof typeof providers
export type Config = { provider: Provider; port: number; key: string }
export type Message = { role: string; content: string }

export function endpoint({ port }: Config) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error(tr('Укажите порт от 1024 до 65535.'))
  return 'http://127.0.0.1:' + port
}

async function local(config: Config, path: string, signal: AbortSignal, body?: object) {
  const url = endpoint(config) + path
  const headers = new Headers()
  if (body) headers.set('Content-Type', 'application/json')
  if (config.key && config.provider !== 'ollama') headers.set('Authorization', 'Bearer ' + config.key)
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    signal,
    mode: 'cors',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => {
    if (signal.aborted) throw Error(tr('Подключение прервано. Проверьте порт и повторите попытку.'))
    throw Error(tr('Нет связи с локальным сервером. Проверьте порт, доступ к локальной сети и CORS.'))
  })
  if (!response.ok) {
    if (response.status === 401 || response.status === 403)
      throw Error(tr('Сервер отклонил доступ. Проверьте ключ и разрешённый источник.'))
    throw Error(
      tr('Локальный сервер вернул HTTP') + ' ' + response.status + tr('. Проверьте выбранную модель.'),
    )
  }
  return response
}

export async function discover(config: Config, signal: AbortSignal): Promise<Model[]> {
  const ollama = config.provider === 'ollama'
  const response = await local(config, ollama ? '/api/tags' : '/v1/models', signal)
  const data = await response.json()
  const rows = ollama ? data?.models : data?.data
  if (!Array.isArray(rows)) throw Error(tr('Не удалось прочитать список моделей. Проверьте тип сервера.'))
  const ids = new Set<string>()
  for (const row of rows) {
    const id = ollama ? row?.name : row?.id
    if (typeof id !== 'string' || !id.trim() || id.length > 512) continue
    if (ollama && (row.remote_model || row.remote_host || /[:-]cloud$/i.test(id))) continue
    ids.add(id)
  }
  if (!ids.size) throw Error(tr('Сервер доступен. Загрузите локальную модель и повторите подключение.'))
  return [...ids].map((id) => ({ id, name: id }))
}

// Normalize Ollama NDJSON and OpenAI-compatible SSE to the same streamed
// text + receipt contract as the desktop client. A partial reply never commits.
export async function complete(
  config: Config,
  model: string,
  messages: Message[],
  signal: AbortSignal,
  finish: (
    answer: string,
    energy?: Energy,
  ) => { id: string; turn: string } | Promise<{ id: string; turn: string }>,
  limits?: { power?: PowerMode; tokens?: number; characters?: number },
) {
  const ollama = config.provider === 'ollama'
  const response = await local(config, ollama ? '/api/chat' : '/v1/chat/completions', signal, {
    model,
    messages,
    stream: true,
    ...(config.provider === 'airllm' ? { power: limits?.power } : {}),
    ...(limits?.tokens &&
      (ollama ? { options: { num_predict: limits.tokens } } : { max_tokens: limits.tokens })),
  })
  if (!response.body) throw Error(tr('Нет потока ответа.'))
  let energy: Energy | undefined
  let rest = '',
    answer = '',
    done = false
  const enc = new TextEncoder()
  async function line(raw: string, controller: TransformStreamDefaultController<Uint8Array>) {
    const value = raw.trim()
    if (!value || done || (!ollama && !value.startsWith('data:'))) return
    const json = ollama ? value : value.slice(5).trim()
    const event = json === '[DONE]' && !ollama ? null : JSON.parse(json)
    if (event?.error) throw Error(tr('Ошибка локальной модели. Проверьте журнал сервера.'))
    if (config.provider === 'airllm' && event?.meter)
      controller.enqueue(enc.encode(JSON.stringify({ meter: event.meter }) + '\n'))
    if (config.provider === 'airllm' && event?.energy) energy = event.energy
    const content = ollama ? event?.message?.content : event?.choices?.[0]?.delta?.content
    if (typeof content === 'string' && content) {
      answer += content
      if (answer.length > (limits?.characters ?? 500000)) throw Error(tr('Ответ слишком длинный.'))
      controller.enqueue(enc.encode(JSON.stringify({ text: content }) + '\n'))
    }
    if (ollama ? event?.done === true : json === '[DONE]') {
      signal.throwIfAborted()
      if (!answer.trim()) throw Error(tr('Модель вернула пустой ответ.'))
      done = true
      controller.enqueue(enc.encode(JSON.stringify(await finish(answer, energy)) + '\n'))
      controller.terminate()
    }
  }
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
    new TransformStream<string, Uint8Array>({
      async transform(chunk, controller) {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()!
        if (rest.length > (limits?.characters ? 65536 : 2000000))
          throw Error(tr('Превышен размер сообщения.'))
        for (const part of lines) await line(part, controller)
      },
      flush(controller) {
        if (rest) return line(rest, controller)
      },
    }),
  )
  return new Response(stream)
}
