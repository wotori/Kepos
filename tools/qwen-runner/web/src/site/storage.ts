import { tr } from '../i18n'
import type { Conversation, Project } from '../api/owner'

type Chat = Omit<Conversation, 'branch'>
type Entry = { chat: Chat; revision: number }
type Change = { chat: Chat } | { remove: string } | { projects: Project[] }

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('kepos-history', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('chats', { keyPath: 'chat.id' }).createIndex('recent', 'revision')
      request.result.createObjectStore('meta')
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
  })
}

function read(db: IDBDatabase) {
  return new Promise<{ entries: Entry[]; projects: Project[]; revision: number }>((resolve, reject) => {
    const tx = db.transaction(['chats', 'meta'])
    const entries = tx.objectStore('chats').index('recent').getAll()
    const projects = tx.objectStore('meta').get('projects')
    const revision = tx.objectStore('meta').get('revision')
    tx.onabort = () => reject(tx.error)
    tx.oncomplete = () =>
      resolve({ entries: entries.result, projects: projects.result ?? [], revision: revision.result ?? 0 })
  })
}

// Commit only the changed records. Reject stale tabs before they can resurrect
// a deleted conversation or overwrite a newer project catalog.
function persist(db: IDBDatabase, changes: Change[], revision: number) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['chats', 'meta'], 'readwrite')
    const meta = tx.objectStore('meta')
    const check = meta.get('revision')
    tx.onabort = () =>
      reject(tx.error ?? Error(tr('История изменилась в другой вкладке. Откройте её заново.')))
    tx.oncomplete = () => resolve()
    check.onsuccess = () => {
      if ((check.result ?? 0) !== revision) return tx.abort()
      const chats = tx.objectStore('chats')
      for (const item of changes) {
        if ('projects' in item) meta.put(item.projects, 'projects')
        else if ('remove' in item) chats.delete(item.remove)
        else chats.put({ chat: item.chat, revision: revision + 1 })
      }
      meta.put(revision + 1, 'revision')
    }
  })
}

export function browserStorage() {
  const rows = new Map<string, Chat>()
  let projects: Project[] = []
  let db: IDBDatabase | undefined
  let revision = 0
  let queue = Promise.resolve()
  let changes: Change[] = []
  const storage = {
    transaction<T>(mutating: boolean, action: () => T) {
      return mutating ? write(action) : action()
    },
    load(id: string) {
      const row = rows.get(id)
      if (!row) throw Error(tr('Беседа удалена.'))
      return structuredClone(row)
    },
    list<T>(summary: (row: Chat) => T) {
      return [...rows.values()].reverse().map(summary)
    },
    save(row: Chat) {
      changes.push({ chat: structuredClone(row) })
    },
    remove(id: string) {
      changes.push({ remove: id })
    },
    projects: {
      read: () => structuredClone(projects),
      write: (value: Project[]) => changes.push({ projects: structuredClone(value) }),
    },
  }
  function write<T>(action: () => T) {
    const operation = queue.then(async () => {
      changes = []
      try {
        const result = action()
        if (!changes.length) return result
        if (db) await persist(db, changes, revision)
        for (const item of changes) {
          if ('projects' in item) projects = item.projects
          else if ('remove' in item) rows.delete(item.remove)
          else {
            rows.delete(item.chat.id)
            rows.set(item.chat.id, item.chat)
          }
        }
        revision++
        return result
      } finally {
        changes = []
      }
    })
    queue = operation.then(
      () => {},
      () => {},
    )
    return operation
  }
  async function enable() {
    if (db) return
    if (revision) throw Error(tr('Сначала экспортируйте временные беседы и перезагрузите страницу.'))
    const connection = await open()
    try {
      const snapshot = await read(connection)
      if (revision) throw Error(tr('Откройте историю в новой вкладке.'))
      for (const { chat } of snapshot.entries) rows.set(chat.id, chat)
      projects = snapshot.projects
      revision = snapshot.revision
      db = connection
    } catch (error) {
      connection.close()
      throw error
    }
  }
  return { storage, enable }
}
