import { conversations } from '../../../kepos/conversations.mjs'
import type { Conversation, Model, OwnerApi, Routes, Summary } from '../api/owner'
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
      list(summary: (row: Record) => Summary) {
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
          return { chats: store.list() }
        case '/graph':
          return store.graph((data as { id: string }).id)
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
    async send({ model, ...target }, signal) {
      if (!local || !local.models.some((m) => m.id === model)) throw Error('Сначала подключите модель.')
      const task = store.begin({ ...target, model })
      return complete(local.config, model, task.messages, signal, task.finish)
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
