import type { SendRequest, Target, Execution } from './owner'
import type { TaskUsage } from '../state/answer'

export type TaskRequest = Extract<SendRequest, { protocol: 1 }>
export type Job = Target & {
  requestId: string
  state: 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'needs_input' | 'unknown'
  mode: 'chat' | 'agent'
  model: string
  question: string
  createdAt: number
  seq: number
  group?: string
  turn?: string
  execution?: Execution
  message?: string
  dependsOn?: string
}
export type Recovery = Target & {
  requestId: string
  stamp: number
  files: { name: string; state: 'original' | 'published' | 'different' | 'unavailable' }[]
}
export type Review = { files: { name: string; before: string | null; after: string }[]; checks: string[] }
type Event = { seq: number; type: string; text?: string; stage?: string; budget?: TaskUsage }
export type QueueChange =
  | { type: 'edit'; question: string }
  | { type: 'discard' }
  | { type: 'swap'; otherId: string; otherSeq: number }
type Call = (path: '/jobs' | '/file-set', body: object, signal?: AbortSignal) => Promise<Response>

export function taskClient(call: Call) {
  async function request<T>(path: '/jobs' | '/file-set', body: object, signal?: AbortSignal): Promise<T> {
    const data = await (await call(path, body, signal)).json()
    if (typeof data.error === 'string') throw Error(data.error)
    return data
  }
  return {
    list: () => request<{ jobs: Job[]; canRevise?: boolean }>('/jobs', { action: 'list' }),
    revise: ({ requestId, seq }: Job, change: QueueChange) =>
      request('/jobs', { action: 'revise', requestId, seq, change }),
    events: (requestId: string, after: number) =>
      request<{ job: Job; events: Event[]; reset: boolean }>('/jobs', { action: 'events', requestId, after }),
    submit: (job: TaskRequest, group?: string, path?: string[]) =>
      request<{ job: Job }>('/jobs', { action: 'submit', request: job, group, ...(path ? { path } : {}) }),
    control: (action: 'cancel' | 'resume' | 'remove' | 'checked', requestId: string) =>
      request('/jobs', {
        action,
        requestId,
        ...(action === 'resume' || action === 'checked' ? { confirm: true } : {}),
      }),
    inspect: () => request<{ items: Recovery[] }>('/jobs', { action: 'inspect' }),
    plan: (job: TaskRequest, names: string[] | undefined, signal: AbortSignal) =>
      request<{ token: string; names: string[]; usage: TaskUsage }>(
        '/file-set',
        { action: 'plan', request: job, names },
        signal,
      ),
    prepare: (token: string, names: string[], signal: AbortSignal) =>
      request<{ token: string; preview: Review; usage: TaskUsage }>(
        '/file-set',
        { action: 'prepare', token, names, confirm: true },
        signal,
      ),
    progress: (token: string) =>
      request<{ stage?: string; usage?: TaskUsage }>('/file-set', { action: 'progress', token }),
    publish: (token: string) =>
      request<Target & { turn: string }>('/file-set', { action: 'publish', token, confirm: true }),
    discard: (token: string) => request('/file-set', { action: 'discard', token }),
  }
}
export type TaskClient = ReturnType<typeof taskClient>
