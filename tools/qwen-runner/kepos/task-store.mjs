// SQLite owns queue metadata and the boundary between two different stores.
// An intent commits *before* any filesystem operation. The final receipt is
// written inside the history transaction. Recovery observes versions only.
// Neither the journal nor an imported conversation conveys editing rights.
import { createHash } from 'node:crypto'

export const jobLifetime = 7 * 86400000
export const jobCapacity = 64
const digest = (value) => (value === null ? null : createHash('sha256').update(value).digest('hex'))

export function taskStore(db, writer) {
  if (!writer)
    db.exec(`
    CREATE TABLE IF NOT EXISTS owner_jobs(
      request TEXT PRIMARY KEY, data TEXT NOT NULL,
      chat TEXT AS (json_extract(data,'$.id')),
      branch TEXT AS (json_extract(data,'$.branch')),
      turn TEXT AS (json_extract(data,'$.turn'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS owner_receipts(
      request TEXT PRIMARY KEY, chat TEXT NOT NULL, branch TEXT NOT NULL,
      turn TEXT, stamp INTEGER NOT NULL, paths TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS owner_job_chat ON owner_jobs(chat);
    CREATE INDEX IF NOT EXISTS owner_receipt_chat ON owner_receipts(chat);
    CREATE TRIGGER IF NOT EXISTS drop_owner_state AFTER DELETE ON chats BEGIN
      DELETE FROM owner_jobs WHERE chat=old.id;
      DELETE FROM owner_receipts WHERE chat=old.id;
    END;
  `)
  const insert = db.prepare('INSERT INTO owner_jobs(request,data) VALUES (?,?)')
  // A turn transaction can bind the chat and turn before its scheduler
  // receives the acknowledgement. Neither a cursor checkpoint nor a
  // follower cancellation may overwrite those bindings with an older copy.
  const change = db.prepare(`UPDATE owner_jobs SET data=json_patch(?, CASE
    WHEN turn IS NOT NULL THEN json_object('id',chat,'turn',turn)
    WHEN chat<>'' THEN json_object('id',chat)
    ELSE '{}' END) WHERE request=?`)
  const cursor = db.prepare("UPDATE owner_jobs SET data=json_set(data,'$.seq',?) WHERE request=?")
  const recorded = db.prepare(`SELECT r.chat AS id,r.branch,r.turn,t.data FROM owner_receipts r
    JOIN turns t ON r.chat=t.chat AND r.turn=t.id AND r.branch=t.branch WHERE r.request=?`)
  const exists = db.prepare('SELECT 1 FROM owner_jobs WHERE request=?')
  // A single SQLite read sees both the journal and the receipt in the same
  // snapshot. Return no paths, tool permissions, log, answer or live events.
  const monitor = db.prepare(`SELECT
    json_extract(j.data,'$.state') AS state,
    json_extract(j.data,'$.updatedAt') AS updatedAt,
    json_extract(j.data,'$.request.question') AS question,
    json_extract(j.data,'$.request.model') AS model,
    json_extract(j.data,'$.request.selection.mode') AS mode,
    r.request IS NOT NULL AND r.turn IS NULL AS pending,
    t.chat AS id, t.branch, t.id AS turn, json_extract(t.data,'$.execution') AS execution
    FROM owner_jobs j
    LEFT JOIN owner_receipts r ON r.request=j.request AND r.branch=j.branch
    LEFT JOIN turns t ON t.chat=r.chat AND t.branch=r.branch AND t.id=r.turn
      AND j.chat=r.chat AND j.turn=r.turn
    WHERE json_extract(j.data,'$.updatedAt')>?
    ORDER BY json_extract(j.data,'$.order'),j.rowid LIMIT ${jobCapacity + 1}`)
  const pending = db.prepare(`SELECT request AS requestId,chat AS id,branch,stamp,paths
    FROM owner_receipts WHERE turn IS NULL ORDER BY stamp DESC`)
  const forget = db.prepare('DELETE FROM owner_receipts WHERE turn IS NULL AND request=?')
  const expire = db.prepare('DELETE FROM owner_receipts WHERE stamp<?')
  function purge() {
    const before = Date.now() - jobLifetime
    if (writer) writer.job({ type: 'purge', before })
    else expire.run(before)
  }
  if (!writer) purge()
  const trim = ['owner_jobs', 'owner_receipts'].map((table) =>
    db.prepare(`
    DELETE FROM ${table} WHERE chat=? AND (
      (branch<>'root' AND branch NOT IN (SELECT json_extract(data,'$.id') FROM branches WHERE chat=?))
      OR (turn IS NOT NULL AND turn NOT IN (SELECT id FROM turns WHERE chat=?))
    )`),
  )
  return {
    purge,
    matchesPath: writer?.matchesPath,
    control: writer?.control,
    enqueue: writer
      ? (record) =>
          writer.job({ type: 'enqueue', request: record.requestId, data: JSON.stringify(record) }) === 1
      : undefined,
    monitor: (since) => monitor.all(since),
    list: () =>
      db
        .prepare('SELECT data FROM owner_jobs ORDER BY rowid')
        .all()
        .map((row) => JSON.parse(row.data)),
    save(record) {
      const data = JSON.stringify(record),
        request = record.requestId
      return writer ? writer.job({ type: 'save', request, data }) : insert.run(request, data)
    },
    update(record) {
      const data = JSON.stringify(record),
        request = record.requestId
      return (
        (writer ? writer.job({ type: 'update', request, data }) : change.run(data, request).changes) === 1
      )
    },
    checkpoint: (request, seq) =>
      (writer ? writer.job({ type: 'checkpoint', request, seq }) : cursor.run(seq, request).changes) === 1,
    has: (request) => !!exists.get(request),
    remove: (request) =>
      writer
        ? writer.job({ type: 'remove', request })
        : db.prepare('DELETE FROM owner_jobs WHERE request=?').run(request),
    recorded(request) {
      const row = recorded.get(request)
      if (!row) return
      const { id, branch, turn, data } = row
      return { id, branch, turn, execution: JSON.parse(data).execution }
    },
    prune(id) {
      if (writer) throw Error('pruning is part of the Rust save transaction')
      for (const statement of trim) statement.run(id, id, id)
    },
    prepare(request, { id, branch }, changes) {
      purge()
      const paths = changes.map(({ name, before, after }) => ({
        name,
        before: digest(before),
        after: digest(after),
      }))
      if (writer)
        return writer.job({
          type: 'prepare',
          request,
          id,
          branch,
          stamp: Date.now(),
          paths: JSON.stringify(paths),
        })
      db.prepare('INSERT INTO owner_receipts VALUES(?,?,?,NULL,?,?)').run(
        request,
        id,
        branch,
        Date.now(),
        JSON.stringify(paths),
      )
    },
    // Invoked with the write lock held, after the conversation was saved.
    commit(request, { id, turn }, branch) {
      if (!request) return
      if (writer) return writer.receipt({ type: 'receipt', request, id, turn, branch, stamp: Date.now() })
      const saved = db
        .prepare(
          `UPDATE owner_receipts SET turn=?,paths=NULL,stamp=?
        WHERE request=? AND chat=? AND branch=? AND turn IS NULL`,
        )
        .run(turn, Date.now(), request, id, branch)
      if (exists.get(request)) {
        if (!saved.changes)
          db.prepare('INSERT INTO owner_receipts VALUES(?,?,?,?,?,NULL)').run(
            request,
            id,
            branch,
            turn,
            Date.now(),
          )
        // Tie the first result and pending siblings to the new chat inside
        // COMMIT so a concurrent delete can also remove unfinished jobs.
        db.prepare(
          `UPDATE owner_jobs SET data=json_set(data,'$.id',?)
          WHERE chat='' AND json_extract(data,'$.group')=
          (SELECT json_extract(data,'$.group') FROM owner_jobs WHERE request=?)`,
        ).run(id, request)
        db.prepare("UPDATE owner_jobs SET data=json_set(data,'$.id',?,'$.turn',?) WHERE request=?").run(
          id,
          turn,
          request,
        )
      }
    },
    pending(request) {
      return !!db.prepare('SELECT 1 FROM owner_receipts WHERE request=? AND turn IS NULL').get(request)
    },
    forget: (request) =>
      (writer ? writer.job({ type: 'forget', request }) : forget.run(request).changes) === 1,
    inspect(files) {
      purge()
      return pending.all().map(({ paths, ...entry }) => {
        const items = JSON.parse(paths).map(({ name, before, after }) => {
          let state = 'unavailable'
          try {
            const actual = files.recoveryVersion({ ...entry, name })
            state = actual === before ? 'original' : actual === after ? 'published' : 'different'
          } catch {
            /* Unsafe paths are not followed. */
          }
          return { name, state }
        })
        return { ...entry, files: items }
      })
    },
  }
}
