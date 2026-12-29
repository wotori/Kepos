import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { history } from '../../qwen-runner/history.mjs'
import { sqliteRepository } from '../../qwen-runner/kepos/sqlite.mjs'

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-tree-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('tree commands reproduce each immediate view on an independent SQLite reader', (t) => {
  const dir = profile(t)
  const host = history(dir, { rust: true })
  t.after(() => host.close())
  const reader = history(dir)
  t.after(() => reader.close())
  const frames = []
  const send = Worker.prototype.postMessage
  t.mock.method(Worker.prototype, 'postMessage', function (message, ...rest) {
    if (message?.line) {
      const { command } = JSON.parse(message.line)
      if (command.type === 'commit') frames.push(command.change)
    }
    return send.call(this, message, ...rest)
  })
  const { id, turn } = host.begin({ model: 'm', question: 'Связь' }).finish('протокол')
  const anchor = { at: turn, side: 'answer', start: 0, quote: 'протокол' }
  function edit(type, route, data) {
    const view = host.edit(route, { id, ...data })
    const frame = frames.at(-1)
    assert.equal(frame.type, 'edit')
    assert.equal(frame.edit.type, 'tree')
    assert.equal(frame.edit.operation.type, type)
    if (!view.deleted) {
      const saved = reader.edit('/read', { id, branch: view.branch })
      assert.deepEqual(saved, JSON.parse(JSON.stringify(view)))
    }
    return view
  }
  const { branch } = edit('fork', '/branch', { ...anchor, question: 'Какие ещё есть протоколы?' })
  const { turn: child } = host
    .begin({ id, branch, model: 'm', question: 'Какие ещё есть протоколы?' })
    .finish('Modbus')
  const sub = edit('fork', '/branch', { ...anchor, branch, title: 'Ещё одна ветка' })
  const selected = { branch, at: child, side: 'answer', start: 0, quote: 'Modbus' }
  const note = edit('add_note', '/note', { ...selected, text: 'Протокол', marker: 'green', insight: true })
    .notes[0].id
  edit('update_note', '/note', { branch, note, text: 'Протокол обмена', marker: 'red' })
  edit('underline', '/note', { branch, note, underline: false })
  edit('add_note', '/note', { ...selected, text: 'Комментарий', parent: note })
  edit('remove_note', '/delete', { branch, note, confirm: true })
  const cut = { branches: [branch, sub.branch], questions: 1, snapshot: [{ id: child, notes: 0 }] }
  edit('add_note', '/note', { ...selected, text: 'Комментарий' })
  assert.throws(() => host.edit('/delete', { id, branch, cut, confirm: true }), /stale/)
  cut.snapshot[0].notes = 1
  edit('cut', '/delete', { branch, cut, confirm: true })
  assert.deepEqual(reader.search('Modbus'), [])
  assert.equal(
    edit('remove_turn', '/delete-turn', { branch: 'root', turn, notes: [], last: true, confirm: true })
      .deleted,
    true,
  )
  assert.deepEqual(reader.list(), [])
  assert.deepEqual(reader.search('протокол'), [])
})

test('incompatible legacy data cannot downgrade stale last-pair edits to a chat deletion', (t) => {
  const dir = profile(t)
  const host = history(dir)
  const { id, turn } = host.begin({ model: 'm', question: 'Проверка' }).finish('legacy\ud800')
  host.close()
  const storage = sqliteRepository(dir, { rust: true })
  t.after(() => storage.close())
  const remove = (key) =>
    storage.transaction(true, () => {
      const chat = storage.load(id)
      storage.saveEdit(
        chat,
        {
          type: 'tree',
          branch: 'root',
          operation: { type: 'remove_turn', turn: key, confirm: true, last: true, notes: [] },
        },
        1,
      )
    })
  assert.throws(() => remove('missing'), /stale/)
  assert.equal(storage.transaction(false, () => storage.load(id)).turns[0].id, turn)
  remove(turn)
  assert.deepEqual(
    storage.transaction(false, () => storage.list()),
    [],
  )
})

test('an old annotation without an id survives a new fork', (t) => {
  const dir = profile(t)
  const host = history(dir)
  const { id, turn } = host.begin({ model: 'm', question: 'Legacy' }).finish('Answer')
  host.close()
  const legacy = sqliteRepository(dir)
  const note = { at: turn, side: 'answer', start: 0, quote: 'Answer', text: 'Original' }
  legacy.transaction(true, () => {
    const chat = legacy.load(id)
    chat.notes.push(note)
    legacy.save(chat)
  })
  legacy.close()
  const rust = history(dir, { rust: true })
  t.after(() => rust.close())
  const { branch } = rust.edit('/branch', { id, ...note, title: 'Follow-up' })
  assert.deepEqual(rust.edit('/read', { id, branch }).notes, [note])
})
