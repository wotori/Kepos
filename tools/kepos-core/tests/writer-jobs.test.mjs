// Exercise the same synchronous journal contract with each writer. A second
// Node connection sees only committed rows, even during simulated publication.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { history } from '../../qwen-runner/history.mjs'

const completed = { mode: 'chat', outcome: 'completed' }
const created = { mode: 'agent', operation: 'create', outcome: 'completed', check: 'skipped' }
const changes = [{ name: 'demo.py', before: null, after: 'private-source' }]
const digest = (text) => createHash('sha256').update(text).digest('hex')

function fixture(t, rust) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-journal-'))
  let writer, reader, db
  t.after(() => {
    db?.close()
    reader?.close()
    writer?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  writer = rust ? history(dir, { rust: true }) : history(dir)
  reader = history(dir)
  db = new DatabaseSync(join(dir, 'kepos.sqlite'))
  const receipt = db.prepare('SELECT turn,paths FROM owner_receipts WHERE request=?')
  let order = 0
  function enqueue({ id = '', branch = 'root', group = randomUUID(), agent = false } = {}) {
    const requestId = randomUUID()
    order++
    const question = agent ? 'Создай demo.py без запуска' : 'Вопрос ' + order
    const selection = agent
      ? { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 }
      : { mode: 'chat' }
    const request = {
      protocol: 1,
      requestId,
      id,
      branch,
      question,
      model: 'fake',
      selection,
      thinking: false,
    }
    const path = id ? writer.edit('/read', { id, branch }).turns.map((turn) => turn.id) : []
    const state = 'queued'
    const seq = 1
    const now = Date.now()
    const log = [{ type: 'status', state, seq }]
    const job = {
      requestId,
      id,
      branch,
      group,
      request,
      createdAt: now,
      updatedAt: now,
      order,
      state,
      seq,
      log,
      path,
    }
    writer.tasks.save(job)
    return job
  }
  return { writer, reader, db, enqueue, receipt: (request) => receipt.get(request) }
}

for (const rust of [false, true]) {
  test(`checkpoint and stale scheduler updates cannot detach queued siblings (rust=${rust})`, (t) => {
    const { writer, reader, enqueue, receipt } = fixture(t, rust)
    const { tasks } = writer
    const stamp = () => writer.readStamp().revision.split('/')
    const [version, writes] = stamp()
    const first = enqueue({ agent: true })
    const sibling = enqueue({ group: first.group })
    const other = enqueue()
    const [afterVersion, afterWrites] = stamp()
    if (rust) {
      assert.notEqual(afterVersion, version)
      assert.equal(afterWrites, writes)
    } else assert.notEqual(afterWrites, writes)
    assert.throws(() => tasks.save(first))
    const task = writer.begin(first.request)
    tasks.prepare(first.requestId, task.destination, changes)
    const { id, turn } = task.finish('Ответ', undefined, created, first.requestId)
    assert.deepEqual(reader.tasks.recorded(first.requestId), { id, branch: 'root', turn, execution: created })
    assert.equal(receipt(first.requestId).paths, null)
    assert.equal(tasks.checkpoint(first.requestId, 17), true)
    assert.deepEqual(reader.tasks.list(), [{ ...first, id, turn, seq: 17 }, { ...sibling, id }, other])
    const done = { ...first, seq: 18, state: 'completed', execution: created }
    const cancelled = { ...sibling, state: 'cancelled' }
    assert.equal(tasks.update(done), true)
    assert.equal(tasks.update(cancelled), true)
    assert.deepEqual(reader.tasks.list(), [{ ...done, id, turn }, { ...cancelled, id }, other])
    assert.deepEqual(
      reader.tasks.monitor(0).map((row) => row.turn),
      [turn, null, null],
    )
    reader.edit('/delete', { id, confirm: true })
    assert.equal(tasks.update(done), false)
    assert.equal(tasks.checkpoint(sibling.requestId, 5), false)
    assert.equal(receipt(first.requestId), undefined)
    assert.deepEqual(tasks.list(), [other])
    tasks.remove(other.requestId)
    assert.equal(reader.tasks.has(other.requestId), false)
    assert.equal(tasks.update(other), false)
    if (rust) assert.equal(stamp()[1], writes)
  })

  test(`late receipt failure leaves only the durable intent and pre-publication queue (rust=${rust})`, (t) => {
    const { writer, reader, enqueue, db, receipt } = fixture(t, rust)
    const job = enqueue({ agent: true })
    const sibling = enqueue({ group: job.group })
    const { requestId } = job
    const task = writer.begin(job.request)
    writer.tasks.prepare(requestId, task.destination, changes)
    assert.equal(writer.tasks.checkpoint(requestId, 8), true)
    const intent = receipt(requestId)
    assert.deepEqual(JSON.parse(intent.paths), [
      { name: 'demo.py', before: null, after: digest('private-source') },
    ])
    // Fail within SQLite, after the new conversation and FTS records have
    // been written and after the callback has returned successfully.
    db.exec(`CREATE TRIGGER stop_receipt AFTER UPDATE OF turn ON owner_receipts
      WHEN new.turn IS NOT NULL BEGIN SELECT RAISE(ABORT, 'late receipt failure'); END`)
    const published = []
    function publish(destination) {
      published.push(destination)
      return 'Rollbackword'
    }
    assert.throws(() => task.finish(publish, undefined, created, requestId))
    assert.deepEqual(published, [task.destination])
    assert.deepEqual(reader.list(), [])
    assert.deepEqual(reader.search('Rollbackword'), [])
    assert.deepEqual(reader.tasks.list(), [{ ...job, seq: 8 }, sibling])
    assert.deepEqual(receipt(requestId), intent)
    assert.equal(reader.tasks.monitor(0)[0].pending, 1)
    assert.equal(reader.tasks.recorded(requestId), undefined)
    assert.throws(() => writer.tasks.prepare(requestId, task.destination, changes))
    const files = { recoveryVersion: () => digest('private-source') }
    assert.deepEqual(writer.tasks.inspect(files)[0].files, [{ name: 'demo.py', state: 'published' }])
    assert.equal(writer.tasks.forget(requestId), true)
    assert.equal(reader.tasks.pending(requestId), false)
    assert.equal(writer.tasks.forget(requestId), false)
  })

  test(`foreground intent survives a stale result and committed paths are cleared (rust=${rust})`, (t) => {
    const { writer, reader, receipt } = fixture(t, rust)
    const data = { model: 'fake', question: 'Создай demo.py' }
    const { id } = reader.begin(data).finish('Старт')
    const request = randomUUID()
    const task = writer.begin({ ...data, id })
    writer.tasks.prepare(request, task.destination, changes)
    reader.begin({ ...data, id }).finish('Новый ответ')
    let called = false
    assert.throws(
      () =>
        task.finish(
          () => {
            called = true
            return 'Не публиковать'
          },
          undefined,
          created,
          request,
        ),
      /stale/,
    )
    assert.equal(called, false)
    assert.equal(reader.tasks.pending(request), true)
    assert.equal(writer.tasks.forget(request), true)

    const fresh = randomUUID()
    const next = writer.begin({ ...data, id })
    writer.tasks.prepare(fresh, next.destination, changes)
    const { turn } = next.finish('Готово', undefined, created, fresh)
    assert.deepEqual(reader.tasks.recorded(fresh), { id, branch: 'root', turn, execution: created })
    assert.equal(receipt(fresh).paths, null)
    assert.equal(writer.tasks.forget(fresh), false)
    assert.deepEqual(reader.tasks.list(), [])
    writer.edit('/delete-turn', { id, branch: 'root', turn, confirm: true, last: false, notes: [] })
    assert.equal(receipt(fresh), undefined)
  })

  test(`pruning a turn and a subtree drops only their job and receipt rows (rust=${rust})`, (t) => {
    const { writer, reader, enqueue, receipt } = fixture(t, rust)
    function save(target) {
      const job = enqueue(target)
      const { id, turn } = writer.begin(job.request).finish('Ответ', undefined, completed, job.requestId)
      return { id, turn, requestId: job.requestId }
    }
    const root = save()
    const { id } = root
    function fork(branch, at) {
      return writer.edit('/branch', { id, branch, at, side: 'answer', start: 0, quote: 'Ответ' }).branch
    }
    const branch = fork('root', root.turn)
    const child = save({ id, branch })
    const nested = fork(branch, child.turn)
    const pending = enqueue({ id, branch: nested, agent: true })
    writer.tasks.prepare(pending.requestId, { id, branch: nested }, changes)
    const sibling = save({ id, branch: fork('root', root.turn) })
    const extra = save({ id, branch })
    writer.edit('/delete-turn', { id, branch, turn: extra.turn, confirm: true, last: false, notes: [] })
    assert.equal(receipt(extra.requestId), undefined)
    assert.equal(reader.tasks.has(extra.requestId), false)
    assert.equal(reader.tasks.pending(pending.requestId), true)
    assert.equal(reader.tasks.recorded(child.requestId).turn, child.turn)
    writer.edit('/delete', { id, branch, confirm: true })
    assert.deepEqual(
      reader.tasks.list().map((row) => row.requestId),
      [root.requestId, sibling.requestId],
    )
    assert.equal(receipt(child.requestId), undefined)
    assert.equal(receipt(pending.requestId), undefined)
    assert.equal(reader.tasks.recorded(sibling.requestId).turn, sibling.turn)
    writer.edit('/delete', { id, confirm: true })
    assert.deepEqual(reader.tasks.list(), [])
    assert.equal(receipt(root.requestId), undefined)
    assert.equal(receipt(sibling.requestId), undefined)
  })
}
