// Synchronous store for unit tests of the offline web client's tree operations.
// Browser tests cover the IndexedDB adapter and native tests cover SQLite.
import { randomUUID } from 'node:crypto'
import { conversationRepository } from './repository.mjs'

const stores = new Map()
export function history(name) {
  if (!stores.has(name)) {
    const rows = new Map()
    let projects = []
    stores.set(name, {
      transaction: (_, fn) => fn(),
      load(id) {
        if (!rows.has(id)) throw Error('Беседа удалена.')
        return structuredClone(rows.get(id))
      },
      list: fn => [...rows.values()].reverse().map(fn),
      save: row => rows.set(row.id, structuredClone(row)),
      remove: id => rows.delete(id),
      projects: {
        read: () => structuredClone(projects),
        write: value => { projects = structuredClone(value) },
      },
    })
  }
  return { ...conversationRepository(stores.get(name), randomUUID), close() {} }
}
