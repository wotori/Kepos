import { randomUUID } from 'node:crypto'
import { sqliteRepository } from './kepos/sqlite.mjs'
import { conversationRepository } from './kepos/repository.mjs'
export { prompt } from './kepos/prompt.mjs'

export function history(dir, options) {
  const storage = sqliteRepository(dir, options)
  return {
    ...conversationRepository(storage, randomUUID),
    search: storage.search,
    readStamp: storage.readStamp,
    tasks: storage.tasks,
    close: storage.close,
  }
}
