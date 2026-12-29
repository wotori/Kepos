import { taskStore } from './task-store.mjs'
import { createHistoryWriter, initializeHistory } from './core-writer.mjs'
import { DatabaseSync } from 'node:sqlite'
import { closeSync, lstatSync, openSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { indexChat } from './conversations.mjs'
import { ideaPrompt, ideaRequest } from './ideas.mjs'
import { projectCatalog } from './projects.mjs'
import { legacyChat, legacyProjects } from './storage.mjs'
import { readTree } from '../tree/document.mjs'

const application = 0x4b45504f
const collections = ['turns', 'branches', 'notes', 'topics']
const version = 1

/** @param {string} query @returns {string[]} */
export function searchTerms(query) {
  if (typeof query !== 'string' || query.length > 200) throw Error('query')
  return query.match(/[\p{L}\p{N}]+/gu) ?? []
}

function schema(db) {
  db.exec(`
    CREATE TABLE projects(id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL) STRICT;
    CREATE TABLE chats(
      id TEXT PRIMARY KEY, updated INTEGER NOT NULL, metadata TEXT NOT NULL,
      summary TEXT NOT NULL, project TEXT AS (json_extract(metadata,'$.project'))
    ) STRICT;
    CREATE INDEX recent ON chats(updated DESC);
    CREATE INDEX by_project ON chats(project);
    CREATE TABLE turns(
      rowid INTEGER PRIMARY KEY,
      chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, position INTEGER NOT NULL,
      data TEXT NOT NULL, id TEXT AS (json_extract(data,'$.id')) NOT NULL,
      branch TEXT AS (json_extract(data,'$.branch')) NOT NULL,
      question TEXT AS (json_extract(data,'$.question')) NOT NULL,
      answer TEXT AS (json_extract(data,'$.answer')) NOT NULL,
      UNIQUE(chat,position)
    ) STRICT;
    CREATE INDEX by_turn ON turns(chat,id);
    CREATE INDEX by_branch ON turns(chat,branch,position);
    CREATE VIRTUAL TABLE messages USING fts5(question,answer,content='turns',content_rowid='rowid');
    INSERT INTO messages(messages,rank) VALUES ('secure-delete',1);
    CREATE TRIGGER add_turn AFTER INSERT ON turns BEGIN
      INSERT INTO messages(rowid,question,answer) VALUES(new.rowid,new.question,new.answer);
    END;
    CREATE TRIGGER remove_turn AFTER DELETE ON turns BEGIN
      INSERT INTO messages(messages,rowid,question,answer) VALUES('delete',old.rowid,old.question,old.answer);
    END;
    CREATE TRIGGER change_turn AFTER UPDATE ON turns
    WHEN old.question IS NOT new.question OR old.answer IS NOT new.answer BEGIN
      INSERT INTO messages(messages,rowid,question,answer) VALUES('delete',old.rowid,old.question,old.answer);
      INSERT INTO messages(rowid,question,answer) VALUES(new.rowid,new.question,new.answer);
    END;
  `)
  for (const table of collections.slice(1)) {
    db.exec(`CREATE TABLE ${table}(
      chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, position INTEGER NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(chat,position)
    ) STRICT;`)
  }
}

// No model or network calls during migration. A bad file aborts the entire
// transaction. Never skip a chat, edit its source, or import twice on restart.
function migrate(dir, db, store) {
  const projects = projectCatalog({ read: () => legacyProjects(dir) }).list()
  store.projects.write(projects)
  if (!isDeepStrictEqual(store.projects.read(), projects)) throw Error('Не удалось проверить проекты')
  const files = readdirSync(dir).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name))
  for (const name of files) {
    const id = name.slice(0, -5)
    const { chat: source, modified } = legacyChat(dir, name)
    store.save(source, modified)
    if (!isDeepStrictEqual(store.load(id), source)) throw Error('Не удалось проверить беседу ' + name)
  }
  if (
    db.prepare('SELECT count(*) AS n FROM chats').get().n !== files.length ||
    db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw Error('Проверка базы не пройдена')
  db.exec("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
  db.exec(`PRAGMA application_id=${application}; PRAGMA user_version=${version}`)
}

// JSON.stringify escapes isolated UTF-16 code units, unlike a Unicode pair.
const escapedSurrogate = /\\ud[89a-f][0-9a-f]{2}/i
function needsCompatibility(data, chat) {
  // Some pre-schema archives contain optional labels in the old, untyped
  // shape. Keep using the original projection rather than losing a chat.
  return (
    escapedSurrogate.test(data) ||
    chat.turns.some((t) => typeof t.id !== 'string' || typeof t.branch !== 'string') ||
    [chat.title, chat.project].some((s) => s != null && typeof s !== 'string') ||
    (chat.estimatedDate != null && typeof chat.estimatedDate !== 'boolean') ||
    chat.branches.some(
      (b) =>
        [b.id, b.parent, b.at, b.title].some((s) => typeof s !== 'string') ||
        [b.quote, b.folder, b.titleMode, b.originalTitle].some((s) => s != null && typeof s !== 'string'),
    ) ||
    chat.notes.some(
      (n) =>
        (n.insight != null && typeof n.insight !== 'boolean') || (n.at != null && typeof n.at !== 'string'),
    ) ||
    chat.topics?.some(
      (t) =>
        (t.tags != null && (!Array.isArray(t.tags) || t.tags.some((tag) => typeof tag !== 'string'))) ||
        [t.title, t.category, t.type].some((s) => s != null && typeof s !== 'string'),
    ) ||
    (chat.directions != null &&
      [chat.directions.goals, chat.directions.areas].some(
        (items) => !Array.isArray(items) || items.some((s) => typeof s !== 'string'),
      ))
  )
}

// Rust reads one pinned source per acknowledgement. Only a compatibility
// response before any write permits host decoding. Never retry a failed write.
function populate(dir, db, fresh, apply, decode) {
  if (fresh) {
    try {
      if (!decode(null)) throw Error('projects')
    } catch (cause) {
      throw Error('Не удалось прочитать прежний реестр проектов.', { cause })
    }
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue
      try {
        if (decode(name.slice(0, -5))) continue
      } catch (cause) {
        throw Error('Не удалось перенести файл ' + name + '. Исходные файлы сохранены.', { cause })
      }
      const { chat, modified } = legacyChat(dir, name)
      apply({
        type: 'document',
        data: JSON.stringify(chat),
        updated: modified,
        summary: JSON.stringify(indexChat(chat)),
      })
    }
    return
  }
  const missing = db.prepare("SELECT id FROM chats WHERE json_type(summary,'$.directions') IS NULL").all()
  if (!missing.length) return
  let fallback
  for (const { id } of missing) {
    if (decode(id)) continue
    fallback ??= records(db)
    apply({ type: 'refresh', id, summary: JSON.stringify(indexChat(fallback.load(id))) })
  }
}

// A number on the private compact wire keeps one original row, even when
// deleting a question or cutting a branch has shifted its position. Only
// the same collection, object and serialized contents qualify for reuse.
function compact(chat, original) {
  const doc = { ...chat }
  for (const key of collections) {
    if (!chat[key]) continue
    let last = -1
    doc[key] = chat[key].map((row, pos) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('invalid row')
      const source = original.positions.get(row)
      if (source === undefined || source < pos || source <= last) return row
      const raw = original[key][source]
      if (raw !== JSON.stringify(row) || escapedSurrogate.test(raw)) return row
      last = source
      return source
    })
  }
  return JSON.stringify(doc)
}

function records(db, writer = undefined) {
  const originals = new WeakMap()
  const parts = collections.map((table) => ({
    table,
    rows: db.prepare(`SELECT data FROM ${table} WHERE chat=? ORDER BY position`),
    put: db.prepare(`INSERT INTO ${table}(chat,position,data) VALUES (?,?,?)
      ON CONFLICT(chat,position) DO UPDATE SET data=excluded.data WHERE data<>excluded.data`),
    trim: db.prepare(`DELETE FROM ${table} WHERE chat=? AND position>=?`),
  }))
  const get = db.prepare('SELECT metadata FROM chats WHERE id=?')
  const upsert = db.prepare(`INSERT INTO chats(id,updated,metadata,summary) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,metadata=excluded.metadata,summary=excluded.summary`)
  function load(id) {
    const row = get.get(id)
    if (!row) throw Object.assign(Error('Беседа удалена'), { code: 'ENOENT' })
    const chat = JSON.parse(row.metadata)
    const snapshot = writer?.snapshot()
    const original = snapshot ? { snapshot, id, positions: new WeakMap(), metadata: row.metadata } : {}
    originals.set(chat, original)
    for (const part of parts) {
      const raw = part.rows.all(id).map((r) => r.data)
      original[part.table] = raw
      const items = raw.map((item) => JSON.parse(item))
      if (snapshot) items.forEach((item, i) => original.positions.set(item, i))
      if (items.length || part.table !== 'topics' || chat.topics) chat[part.table] = items
    }
    return chat
  }
  function encode(chat, updated = Date.now()) {
    if (!Array.isArray(chat.turns) || !chat.turns.length) throw Error('empty conversation')
    const meta = { ...chat }
    for (const key of collections) delete meta[key]
    if (chat.topics?.length === 0) meta.topics = []
    const saved = {
      id: chat.id,
      insert: !originals.has(chat),
      updated,
      metadata: JSON.stringify(meta),
      summary: JSON.stringify(indexChat(chat)),
    }
    for (const part of parts) {
      const items = chat[part.table] ?? []
      const prior = originals.get(chat)?.[part.table]
      const changes = []
      items.forEach((item, i) => {
        const value = JSON.stringify(item)
        if (prior?.[i] !== value) changes.push([i, value])
      })
      saved[part.table] = { length: items.length, changes }
    }
    originals.delete(chat)
    return saved
  }
  function save(chat, updated) {
    const row = encode(chat, updated)
    upsert.run(row.id, row.updated, row.metadata, row.summary)
    for (const part of parts) {
      const { length, changes } = row[part.table]
      part.trim.run(row.id, length)
      for (const [pos, value] of changes) part.put.run(row.id, pos, value)
    }
  }
  const all = db.prepare('SELECT summary FROM chats ORDER BY updated DESC, rowid DESC')
  const drop = db.prepare('DELETE FROM chats WHERE id=?')
  const find = db.prepare(`SELECT t.chat AS id, t.id AS turn, t.branch AS branch,
      CASE WHEN instr(highlight(messages,0,char(1),char(2)),char(1))>0 THEN 'question' ELSE 'answer' END AS side,
      substr(snippet(messages,-1,'','','…',12),1,360) AS snippet
    FROM messages JOIN turns t ON t.rowid=messages.rowid
    WHERE messages MATCH ? ORDER BY rank LIMIT 100`)
  return {
    load,
    save,
    document(chat, updated = Date.now(), edit = undefined) {
      const prior = originals.get(chat)
      if (prior && (!prior.snapshot || prior.snapshot !== writer.snapshot() || prior.id !== chat.id))
        throw Error('stale')
      const last = edit?.type === 'tree' && edit.operation.type === 'remove_turn' && edit.operation.last
      if (
        edit &&
        prior &&
        prior.turns.length <= 200 &&
        (edit.type !== 'tree' || chat.notes.every((n) => typeof n.id === 'string')) &&
        !prior.metadata.includes('$serde_json::private::RawValue') &&
        !escapedSurrogate.test(prior.metadata) &&
        !needsCompatibility(JSON.stringify(edit), chat) &&
        !collections.some((key) =>
          prior[key].some(
            (row) => escapedSurrogate.test(row) || row.includes('$serde_json::private::RawValue'),
          ),
        )
      ) {
        originals.delete(chat)
        return { type: 'edit', id: chat.id, updated, edit }
      }
      if (last) {
        // Legacy JSON may be unreadable by serde. Before using the plain
        // delete command, check the locked snapshot, never the caller's view.
        if (!prior || prior.turns.length !== 1 || prior.branches.length) throw Error('stale')
        const turn = JSON.parse(prior.turns[0])
        const { operation } = edit
        const notes = new Set(prior.notes.map((row) => JSON.parse(row).id))
        if (
          operation.confirm !== true ||
          operation.last !== true ||
          edit.branch !== 'root' ||
          turn.branch !== edit.branch ||
          turn.id !== operation.turn ||
          !Array.isArray(operation.notes) ||
          notes.size !== prior.notes.length ||
          operation.notes.length !== notes.size ||
          !operation.notes.every((id) => notes.delete(id))
        )
          throw Error('stale')
        originals.delete(chat)
        return { type: 'delete', id: chat.id }
      }
      const data = prior ? compact(chat, prior) : JSON.stringify(chat)
      if (needsCompatibility(data, chat)) return { type: 'save', chat: encode(chat, updated) }
      originals.delete(chat)
      return prior ? { type: 'compact', data, updated } : { type: 'document', data, updated, insert: true }
    },
    remove(id) {
      drop.run(id)
    },
    list() {
      return all.all().map((r) => JSON.parse(r.summary))
    },
    search(query) {
      const words = searchTerms(query)
      if (!words.length) return []
      return find.all(words.map((w) => '"' + w + '"*').join(' AND ')).map((row) => ({ ...row }))
    },
    projects: {
      read: () =>
        db
          .prepare('SELECT id,name FROM projects ORDER BY position')
          .all()
          .map((r) => ({ ...r })),
      write(rows) {
        db.exec('DELETE FROM projects')
        const put = db.prepare('INSERT INTO projects(id,position,name) VALUES(?,?,?)')
        rows.forEach(({ id, name }, i) => put.run(id, i, name))
      },
    },
  }
}

// The writer only acknowledges the commit. Read the verified citations from
// the same indexed turn afterwards, never from untrusted model output.
function nativeIdeas(db, writer, read, store) {
  const get = db.prepare('SELECT data FROM turns WHERE chat=? AND id=? ORDER BY position LIMIT 1')
  const exists = db.prepare('SELECT 1 FROM chats WHERE id=?')
  return ({ id, turn }) => {
    function lookup() {
      const row = get.get(id, turn)
      if (!row) {
        if (!exists.get(id)) throw Object.assign(Error('Беседа удалена'), { code: 'ENOENT' })
        throw Error('stale')
      }
      const item = JSON.parse(row.data)
      if (item.id !== turn) throw Error('stale')
      return item
    }
    const { answer, ideas } = read(lookup)
    if (Array.isArray(ideas)) return { ideas }
    const messages = ideaPrompt(answer)
    const source = messages[1].content
    function current() {
      const latest = lookup()
      if (latest.answer !== answer) throw Error('stale')
      if (Array.isArray(latest.ideas)) return { ideas: latest.ideas }
    }
    return {
      messages,
      apply(raw) {
        const cached = writer.transaction(read, () => {
          const result = current()
          if (result) return result
          // Legacy JS strings with orphan surrogates cannot cross as Rust strings.
          if (!answer.isWellFormed() || !raw.isWellFormed() || escapedSurrogate.test(raw)) {
            const save = (chat) => writer.change(store.document(chat))
            return ideaRequest(store.load, save, { id, turn }).apply(raw)
          }
          writer.change({ type: 'edit', id, updated: Date.now(), edit: { type: 'ideas', turn, source, raw } })
        })
        const result = cached ?? read(current)
        if (!result) throw Error('stale')
        return result
      },
    }
  }
}

export function sqliteRepository(dir, { rust = false } = {}) {
  const path = join(dir, 'kepos.sqlite')
  const marker = path + '.migrated'
  const stat = (name) => lstatSync(name, { throwIfNoEntry: false })
  if (!stat(dir)?.isDirectory()) throw Error('Некорректная папка Kepos')
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = stat(path + suffix)
    if (file && (!file.isFile() || file.nlink !== 1)) throw Error('Небезопасный путь SQLite')
  }
  const missing = 'Не найдена рабочая база Kepos. Восстановите kepos.sqlite из резервной копии.'
  if (!stat(path)) {
    if (stat(marker)) throw Error(missing)
    try {
      closeSync(openSync(path, 'wx', 0o600))
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const identity = lstatSync(path, { bigint: true })
  const db = new DatabaseSync(path, { readOnly: rust === true })
  let writer
  function checkIdentity() {
    const now = lstatSync(path, { bigint: true })
    if (!now.isFile() || now.nlink !== 1n || now.ino !== identity.ino || now.dev !== identity.dev)
      throw Error('База Kepos была заменена. Перезапустите приложение.')
  }
  function transaction(write, fn) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      // Some SQLite errors automatically roll back the current transaction.
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw error
    }
  }
  try {
    checkIdentity()
    db.exec(
      'PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY;',
    )
    const file = { dev: String(identity.dev), ino: String(identity.ino) }
    function bootstrapNode() {
      const app = db.prepare('PRAGMA application_id').get().application_id
      const current = db.prepare('PRAGMA user_version').get().user_version
      if (app === application && current === version) {
        const store = records(db)
        // Fill only missing projections on upgrade. Leave conversation data
        // and updated times intact, including on installations with no JSON.
        const refresh = db.prepare('UPDATE chats SET summary=? WHERE id=?')
        for (const { id } of db
          .prepare("SELECT id FROM chats WHERE json_type(summary,'$.directions') IS NULL")
          .all()) {
          refresh.run(JSON.stringify(indexChat(store.load(id))), id)
        }
        return store
      }
      if (app || current || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
        throw Error('Неизвестная версия базы Kepos')
      if (stat(marker)) throw Error(missing)
      schema(db)
      const created = records(db)
      migrate(dir, db, created)
      return created
    }
    let store, tasks
    if (rust === true) {
      db.exec('PRAGMA query_only=ON')
      initializeHistory(dir, file, checkIdentity, missing, (...args) => populate(dir, db, ...args))
      checkIdentity()
      writer = createHistoryWriter(dir, file, checkIdentity)
      store = records(db, writer)
      tasks = taskStore(db, writer)
      tasks.purge()
    } else {
      store = transaction(true, bootstrapNode)
      if (!stat(marker)) {
        try {
          closeSync(openSync(marker, 'wx', 0o600))
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
        }
      }
      tasks = transaction(true, () => taskStore(db))
    }
    // data_version observes other connections, total_changes our own.
    // The pair is an invalidation hint, not a durable conversation version.
    const changes = db.prepare('SELECT total_changes() AS writes')
    const versionProbe = db.prepare('PRAGMA data_version')
    const { document, ...recordsApi } = store
    const storage = {
      ...recordsApi,
      tasks,
      transaction,
      readStamp() {
        checkIdentity()
        return {
          ...file,
          revision: versionProbe.get().data_version + '/' + changes.get().writes,
        }
      },
      close() {
        try {
          writer?.stop()
        } finally {
          db.close()
        }
      },
      save(chat, updated) {
        store.save(chat, updated)
        tasks.prune(chat.id)
      },
    }
    if (!writer) return storage
    const read = (callback) => transaction(false, callback)
    return {
      ...storage,
      ideaRequest: nativeIdeas(db, writer, read, store),
      saveTitle(request, raw) {
        const { id, branch } = request
        try {
          writer.transaction(read, () => {
            writer.change({
              type: 'edit',
              id,
              updated: Date.now(),
              edit: { type: 'auto_title', request, raw },
            })
          })
        } catch (error) {
          if (error.message === 'stale') return undefined
          throw error
        }
        // A manual rename between commit and acknowledgement wins as well.
        return read(() => {
          const row =
            branch === 'root'
              ? db.prepare('SELECT metadata AS data FROM chats WHERE id=?').get(id)
              : db
                  .prepare("SELECT data FROM branches WHERE chat=? AND json_extract(data,'$.id')=?")
                  .get(id, branch)
          const target = row && JSON.parse(row.data)
          return target?.titleMode === 'summary' ? target.title : undefined
        })
      },
      saveReflection(id, guard, raw) {
        writer.transaction(read, () => {
          if (!db.prepare('SELECT 1 FROM chats WHERE id=?').get(id)) throw Error('stale')
          writer.change({ type: 'edit', id, updated: Date.now(), edit: { type: 'reflect', guard, raw } })
        })
        // The writer returns only a status. Always return persisted topics,
        // never the unverified proposal or the private snapshot.
        const topics = read(() =>
          db
            .prepare('SELECT data FROM topics WHERE chat=? ORDER BY position')
            .all(id)
            .map((row) => JSON.parse(row.data)),
        )
        if (!topics.length) throw Error('stale')
        return { topics }
      },
      transaction(write, fn) {
        return write ? writer.transaction(read, fn) : read(fn)
      },
      projects: { read: store.projects.read, write: (rows) => writer.change({ type: 'projects', rows }) },
      importTree(input, uuid, legacy) {
        const doc = readTree(input)
        const data = JSON.stringify(doc)
        // Decide before sending a write. Never replay a failed import.
        if (escapedSurrogate.test(data)) return legacy(input)
        const turns = doc.turns.map(() => uuid())
        const branches = doc.branches.map(() => uuid())
        const id = uuid()
        writer.change({ type: 'import', data, ids: { id, turns, branches }, updated: Date.now() })
        return { id, branch: 'root' }
      },
      prepareAppend(target, question) {
        if (!question.isWellFormed() || escapedSurrogate.test(JSON.stringify(target))) return
        return writer.prepareAppend(target)
      },
      save(chat, updated) {
        writer.change(document(chat, updated))
      },
      saveEdit(chat, edit, updated) {
        writer.change(document(chat, updated, edit))
      },
      remove(id) {
        writer.change({ type: 'delete', id })
      },
    }
  } catch (error) {
    writer?.stop()
    db.close()
    throw error
  }
}
