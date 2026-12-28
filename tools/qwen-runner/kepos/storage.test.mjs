import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
  symlinkSync,
  utimesSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { dataDirectory } from './desktop.mjs'
import { history } from '../history.mjs'
import { sqliteRepository } from './sqlite.mjs'

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-sqlite-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('execution outcomes survive SQLite reopen but are absent from old turns, prompts and tree transfers', (t) => {
  const dir = folder(t)
  const first = history(dir)
  const model = 'llama'
  const old = first.begin({ model, question: 'Legacy' }).finish('Создан `timer.py`.')
  const target = { model, id: old.id }
  const chat = { mode: 'chat', outcome: 'completed' }
  const agent = { mode: 'agent', outcome: 'completed', operation: 'create', check: 'passed' }
  const energy = { mode: 'standard', seconds: 1, samples: 0 }
  const answer = first.begin({ ...target, question: 'Explain' }).finish('Explanation', energy, chat)
  assert.deepEqual(answer.execution, chat)
  assert.equal(answer.energy.mode, 'standard')
  let published = false
  const action = first.begin({ ...target, question: 'Save' }).finish(
    () => {
      published = true
      return 'Done'
    },
    undefined,
    () => {
      assert.equal(published, true)
      return agent
    },
  )
  assert.deepEqual(action.execution, agent)
  const inactive = { mode: 'agent', outcome: 'needs_input' }
  first.begin({ ...target, question: 'More' }).finish('Which file?', undefined, inactive)
  first.close()

  const db = history(dir)
  t.after(() => db.close())
  const turns = db.edit('/read', target).turns
  assert.ok(!('execution' in turns[0]))
  const expected = [undefined, chat, agent, inactive]
  assert.deepEqual(
    turns.map((turn) => turn.execution),
    expected,
  )
  for (const withThoughts of [false, true])
    assert.deepEqual(
      db.graph(old.id, withThoughts).turns.map((turn) => turn.execution),
      expected,
    )
  const prompt = db.begin({ ...target, question: 'Continue' }).messages
  assert.doesNotMatch(JSON.stringify(prompt), /execution|needs_input|passed/)
  for (const view of [undefined, { layout: 'lines', structure: 'original' }]) {
    const doc = db.exportTree(old.id, view)
    assert.doesNotMatch(JSON.stringify(doc), /execution|needs_input|passed/)
    const imported = db.importTree(doc)
    assert.ok(db.edit('/read', imported).turns.every((turn) => !('execution' in turn)))
    doc.turns[0].execution = agent
    assert.throws(() => db.importTree(doc))
  }
})

test('execution is produced only after the stale check and rejects capability fields', (t) => {
  const db = history(folder(t))
  t.after(() => db.close())
  const data = { question: 'Test', model: 'llama' }
  const { id } = db.begin(data).finish('Old')
  const start = () => db.begin({ ...data, id })
  const pending = start()
  start().finish('New')
  let read = false
  assert.throws(
    () =>
      pending.finish('Stale', undefined, () => {
        read = true
      }),
    /stale/,
  )
  assert.equal(read, false)
  assert.throws(
    () =>
      start().finish('Bad', undefined, {
        mode: 'agent',
        outcome: 'completed',
        operation: 'edit',
        target: { name: 'private' },
      }),
    /execution/,
  )
  assert.equal(db.edit('/read', { id }).turns.length, 2)
})

test('one atomic migration preserves legacy IDs, fallback dates, projects, private artifacts and portable JSON', (t) => {
  const dir = folder(t),
    id = randomUUID(),
    file = join(dir, id + '.json')
  const project = { id: randomUUID(), name: 'Workshop' }
  writeFileSync(join(dir, 'projects'), JSON.stringify([project]))
  const raw = JSON.stringify({
    id,
    project: project.id,
    turns: [
      { question: 'Start', answer: 'Line', ideas: [], execution: { target: { name: 'private' } } },
      { id: 'other', branch: 'b', question: 'Fork', answer: 'Response' },
    ],
    branches: [
      { id: 'b', parent: 'root', title: 'Branch', at: 't0', side: 'answer', start: 0, quote: 'Line' },
    ],
    notes: [{ id: 'n', parent: '', at: 't0', text: 'Private note', side: 'answer', start: 0, quote: 'Line' }],
    topics: [{ title: 'Group', turns: ['t0', 'other'], tags: ['RS-485'] }],
    extra: { future: true },
  })
  writeFileSync(file, raw)
  utimesSync(file, 1600000000, 1600000000)
  const first = history(dir)
  assert.equal(statSync(join(dir, 'kepos.sqlite')).mode & 0o777, 0o600)
  const [{ createdAt, estimatedDate }] = first.list()
  assert.equal(createdAt, 1600000000000)
  assert.equal(estimatedDate, true)
  assert.equal(first.sessions().chats[0].project, project.id)
  assert.deepEqual(first.sessions().projects, [project])
  const view = first.edit('/read', { id, branch: 'b' })
  assert.ok(!('execution' in view.turns[0]))
  assert.ok(!('execution' in first.graph(id).turns[0]))
  assert.deepEqual(view.turns[0].ideas, [])
  assert.deepEqual(view.extra, { future: true })
  assert.equal(view.notes[0].text, 'Private note')
  assert.deepEqual(first.sessions().chats[0].labels.tags, ['RS-485'])
  const portable = first.exportTree(id, { layout: 'lines', structure: 'topics' })
  assert.doesNotMatch(JSON.stringify(portable), /createdAt|estimatedDate|Private note|future|RS-485/)
  assert.equal(first.importTree(portable).branch, 'root')
  first.edit('/rename', { id, title: 'New name' })
  first.close()
  const second = history(dir)
  assert.equal(second.list().length, 2)
  assert.equal(second.edit('/read', { id }).title, 'New name')
  second.edit('/delete', { id, confirm: true })
  second.close()
  assert.equal(readFileSync(file, 'utf8'), raw)
  const third = history(dir)
  assert.equal(third.list().length, 1)
  assert.throws(() => third.edit('/read', { id }))
  third.close()
  renameSync(join(dir, 'kepos.sqlite'), join(dir, 'backup'))
  assert.throws(() => history(dir), /Восстановите/)
})

test('invalid input aborts migration, linked files are refused, a corrected source can retry', (t) => {
  const dir = folder(t),
    id = randomUUID(),
    bad = randomUUID()
  writeFileSync(join(dir, id + '.json'), JSON.stringify({ id, turns: [{ question: 'Hi', answer: 'Yes' }] }))
  const path = join(dir, bad + '.json')
  writeFileSync(path, '{')
  assert.throws(() => history(dir), /перенести/)
  const db = new DatabaseSync(join(dir, 'kepos.sqlite'))
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM sqlite_schema').get().n, 0)
  db.close()
  unlinkSync(path)
  symlinkSync(join(dir, id + '.json'), path)
  assert.throws(() => history(dir))
  unlinkSync(path)
  const store = history(dir)
  assert.equal(store.list().length, 1)
  store.close()
  const other = folder(t)
  symlinkSync(join(dir, 'kepos.sqlite'), join(other, 'kepos.sqlite'))
  assert.throws(() => history(other), /SQLite/)
})

test('two clients see committed changes and cannot revive deleted chats or lose parallel edits', (t) => {
  const dir = folder(t),
    a = history(dir),
    b = history(dir)
  const { id, turn } = a.begin({ question: 'Начало', model: 'demo' }).finish('private body')
  assert.doesNotMatch(JSON.stringify(b.list()), /private body/)
  const pending = a.begin({ id, question: 'Follow', model: 'demo' })
  b.edit('/rename', { id, title: 'Updated' })
  b.edit('/note', { id, at: turn, side: 'answer', quote: 'private', start: 0, text: 'Personal' })
  pending.finish('okay')
  assert.equal(a.list()[0].label, 'Updated')
  assert.equal(a.edit('/read', { id }).notes.length, 1)
  const stale = b.begin({ id, question: 'Stale', model: 'demo' })
  a.edit('/delete', { id, confirm: true })
  assert.throws(() => stale.finish('late'))
  assert.equal(b.list().length, 0)
  a.close()
  b.close()
})

test('repository rollback covers projects, messages and FTS, including updates, pruning and deletion', (t) => {
  const dir = folder(t),
    store = sqliteRepository(dir),
    id = randomUUID()
  const chat = {
    id,
    turns: [{ id: 'a', branch: 'root', question: 'Порт', answer: 'Сигнал Modbus' }],
    notes: [],
    branches: [],
  }
  assert.throws(
    () =>
      store.transaction(true, () => {
        store.save(chat)
        store.projects.write([{ id: 'test', name: 'Test' }])
        throw Error('abort')
      }),
    /abort/,
  )
  assert.deepEqual(store.list(), [])
  assert.deepEqual(store.search('modbus'), [])
  assert.deepEqual(store.projects.read(), [])
  store.close()
  const h = history(dir)
  const row = h.begin({ question: 'Какой порт?', model: 'test' }).finish('Сигнал Modbus')
  const fork = h.edit('/branch', {
    id: row.id,
    at: row.turn,
    side: 'answer',
    quote: 'Сигнал',
    start: 0,
    title: 'Side',
  })
  const tip = h
    .begin({ id: row.id, branch: fork.branch, question: 'RS-485', model: 'test' })
    .finish('Протокол')
  h.begin({ id: row.id, question: 'Ещё', model: 'test' }).finish('Соседний')
  assert.equal(h.search('сигн mod')[0].side, 'answer')
  assert.equal(h.search('RS-485')[0].turn, tip.turn)
  assert.equal(h.search('Сигнал')[0].branch, 'root')
  assert.deepEqual(h.search('" OR *'), [])
  h.edit('/delete', { id: row.id, branch: fork.branch, confirm: true })
  assert.deepEqual(h.search('протокол'), [])
  assert.equal(h.search('сосед')[0].id, row.id)
  h.edit('/delete', { id: row.id, confirm: true })
  assert.deepEqual(h.search('modbus'), [])
  h.close()
})

test('larger local trees round-trip beyond the legacy file limit', (t) => {
  const dir = folder(t),
    store = history(dir)
  const answer = 'Ж'.repeat(60000)
  const { id } = store.begin({ question: 'Начало', model: 'demo' }).finish(answer)
  for (let i = 0; i < 35; i++) store.begin({ id, question: 'Вопрос ' + i, model: 'demo' }).finish(answer)
  store.close()
  const other = history(dir)
  const rows = other.edit('/read', { id }).turns
  assert.equal(rows.length, 36)
  assert.ok(rows.every((row) => row.answer === answer))
  other.close()
})

test('deep branch views keep only the path to the selected anchors', (t) => {
  const a = history(folder(t))
  let { id, turn } = a.begin({ model: 'llama', question: 'Start' }).finish('A'),
    branch = 'root'
  for (let i = 0; i < 25; i++) {
    a.begin({ id, branch, model: 'llama', question: 'discard' }).finish('other fork')
    branch = a.edit('/branch', {
      id,
      branch,
      at: turn,
      side: 'answer',
      quote: 'a',
      start: 0,
      title: 'Layer ' + i,
    }).branch
    turn = a.begin({ id, branch, model: 'llama', question: 'keep ' + i }).finish('a').turn
  }
  const view = a.edit('/read', { id, branch })
  assert.equal(view.turns.length, 26)
  assert.ok(view.turns.every((t) => t.question !== 'discard'))
  a.close()
})

test('Linux desktop keeps prior conversations and otherwise uses local user data', (t) => {
  const home = folder(t)
  const legacy = join(home, 'Library/Application Support/QwenRunner')
  assert.equal(dataDirectory(home, 'darwin'), legacy)
  assert.equal(dataDirectory(home, 'linux'), join(home, '.local/share/kepos'))
  mkdirSync(join(legacy, 'conversations'), { recursive: true })
  assert.equal(dataDirectory(home, 'linux'), legacy)
})
