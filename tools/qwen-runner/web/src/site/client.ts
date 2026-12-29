import { tr } from '../i18n'
import { conversationRepository } from '../../../client/repository.mjs'
import { browserStorage } from './storage'
import { reflectionLimit, reflectionProgress, reflectionTokens } from '../../../client/reflection.mjs'
import { ideaLimit, ideaTokens } from '../../../client/ideas.mjs'
import { readAnswer } from '../api/transport'
import type { Model, OwnerApi, Routes } from '../api/owner'
import { complete, type Config } from './local'

// Only the conversation adapter can persist data. Config and keys stay in this closure.
export function siteClient() {
  const { storage, enable } = browserStorage()
  const store = conversationRepository(storage, () => crypto.randomUUID())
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
        case '/directions':
        case '/rename':
        case '/delete':
        case '/delete-turn':
          return store.edit(path, data)
        default:
          throw Error(tr('Операция доступна только в настольной версии Kepos.'))
      }
    },
    async reflect(data, signal, report) {
      const { id, model } = data
      const job = store.reflectionRequest(data)
      if (job.topics) return { topics: job.topics }
      if (!local || !local.models.some((m) => m.id === model)) throw Error(tr('Сначала подключите модель.'))
      const abort = AbortSignal.any([signal, AbortSignal.timeout(120000)])
      const progress = report ? reflectionProgress(job.pending, report) : undefined
      const response = await complete(local.config, model, job.messages!, abort, () => ({ id, turn: '' }), {
        tokens: reflectionTokens,
        characters: reflectionLimit,
      })
      const { answer } = await readAnswer(response, progress ?? (() => {}))
      abort.throwIfAborted()
      report?.({ phase: 'checking', total: job.pending! })
      return job.apply!(answer)
    },
    async ideas(data, signal) {
      const { id, turn, model } = data
      if (data.auto) throw Error(tr('В браузере доступно только ручное извлечение тезисов.'))
      const job = store.ideaRequest(data)
      if (job.ideas) return { ideas: job.ideas }
      if (!local || !local.models.some((m) => m.id === model)) throw Error(tr('Сначала подключите модель.'))
      const abort = AbortSignal.any([signal, AbortSignal.timeout(120000)])
      const response = await complete(local.config, model, job.messages!, abort, () => ({ id, turn }), {
        tokens: ideaTokens,
        characters: ideaLimit,
      })
      const { answer } = await readAnswer(response, () => {})
      abort.throwIfAborted()
      return job.apply!(answer)
    },
    async send({ model, power, ...target }, signal) {
      if (!local || !local.models.some((m) => m.id === model)) throw Error(tr('Сначала подключите модель.'))
      const task = store.begin({ ...target, model })
      return complete(local.config, model, task.messages, signal, task.finish, {
        power,
        tokens: task.maxTokens,
      })
    },
  }
  return {
    api,
    enable,
    connect(config: Config, models: Model[]) {
      local = { config, models }
    },
    disconnect() {
      local = undefined
    },
  }
}
