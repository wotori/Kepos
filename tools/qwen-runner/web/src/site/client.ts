import { conversations } from '../../../kepos/conversations.mjs'
import { reflectionLimit, reflectionTokens } from '../../../kepos/reflection.mjs'
import { ideaLimit, ideaTokens } from '../../../kepos/ideas.mjs'
import { readAnswer } from '../api/transport'
import type { Conversation, Model, OwnerApi, Routes } from '../api/owner'
import { complete, type Config } from './local'

// This instance belongs to one tab. No localStorage, shared host session,
// account, or calls to the owner's management endpoints.
export function siteClient() {
  type Record = Omit<Conversation, 'branch'>
  const rows = new Map<string, Record>()
  const store = conversations(
    {
      load(id: string) {
        const row = rows.get(id)
        if (!row) throw Error('Беседа удалена.')
        return structuredClone(row)
      },
      save(row: Record) {
        rows.delete(row.id)
        rows.set(row.id, structuredClone(row))
      },
      list<T>(summary: (row: Record) => T) {
        return [...rows.values()].reverse().map(summary)
      },
      remove(id: string) {
        rows.delete(id)
      },
    },
    () => crypto.randomUUID(),
  )
  let local: { config: Config; models: Model[] } | undefined
  const api: OwnerApi = {
    async call<K extends keyof Routes>(
      path: K,
      ...args: Routes[K][0] extends undefined ? [] : [Routes[K][0]]
    ): Promise<Routes[K][1]> {
      const data = args[0]
      switch (path) {
        case '/sessions':
          return store.sessions()
        case '/projects':
          return store.project(data as Routes['/projects'][0])
        case '/tree/import':
          return store.importTree(data)
        case '/tree/export': {
          const { id, view } = data as Routes['/tree/export'][0]
          return store.exportTree(id, view)
        }
        case '/graph': {
          const graph = data as Routes['/graph'][0]
          return store.graph(graph.id, graph.withThoughts === true)
        }
        case '/title':
          return {}
        case '/read':
        case '/branch':
        case '/note':
        case '/rename':
        case '/delete':
          return store.edit(path, data)
        default:
          throw Error('Операция доступна только в настольной версии Kepos.')
      }
    },
    async reflect(data, signal) {
      const { id, model } = data
      const job = store.reflectionRequest(data)
      if (job.topics) return { topics: job.topics }
      if (!local || !local.models.some((m) => m.id === model)) throw Error('Сначала подключите модель.')
      const abort = AbortSignal.any([signal, AbortSignal.timeout(120000)])
      const response = await complete(local.config, model, job.messages!, abort, () => ({ id, turn: '' }), {
        tokens: reflectionTokens,
        characters: reflectionLimit,
      })
      const { answer } = await readAnswer(response, () => {})
      abort.throwIfAborted()
      return job.apply!(answer)
    },
    async ideas(data, signal) {
      const { id, turn, model } = data
      if (data.auto) throw Error('В браузере доступно только ручное извлечение тезисов.')
      const job = store.ideaRequest(data)
      if (job.ideas) return { ideas: job.ideas }
      if (!local || !local.models.some((m) => m.id === model)) throw Error('Сначала подключите модель.')
      const abort = AbortSignal.any([signal, AbortSignal.timeout(120000)])
      const response = await complete(local.config, model, job.messages!, abort, () => ({ id, turn }), {
        tokens: ideaTokens,
        characters: ideaLimit,
      })
      const { answer } = await readAnswer(response, () => {})
      abort.throwIfAborted()
      return job.apply!(answer)
    },
    async send({ model, ...target }, signal) {
      if (!local || !local.models.some((m) => m.id === model)) throw Error('Сначала подключите модель.')
      const task = store.begin({ ...target, model })
      return complete(local.config, model, task.messages, signal, task.finish, { tokens: task.maxTokens })
    },
  }
  return {
    api,
    connect(config: Config, models: Model[]) {
      local = { config, models }
    },
    disconnect() {
      local = undefined
    },
  }
}
