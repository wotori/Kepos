import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { history } from '../history.mjs'
import { classifyTree, validateDirections } from './directions.mjs'

test('directions include older topics, forks and questions without mining replies or notes', () => {
  const chat = {
    turns: [{ question: 'Что такое RS‑485? Чем отличается от RS232?', answer: 'Программирование Python' }],
    branches: [{ title: 'Протоколы' }],
    topics: [{ title: 'Уравнение' }],
    notes: [{ text: 'Психология' }],
  }
  assert.deepEqual(classifyTree(chat), {
    goals: ['Образование', 'Исследование'],
    areas: ['Электроника', 'Сети и связь', 'Математика'],
  })
  assert.deepEqual(
    classifyTree({ turns: [{ question: '...', answer: 'Что такое Modbus?' }], branches: [] }),
    { goals: [], areas: [] },
  )
  assert.throws(() => validateDirections({ goals: ['Other'], areas: [] }))
  for (const area of ['  ', 'Без области', 'X'.repeat(49), {}])
    assert.throws(() => validateDirections({ goals: [], areas: [area] }))
})

test('existing SQLite indexes upgrade in place, manual changes persist privately and can revert', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-directions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const id = randomUUID()
  writeFileSync(
    join(dir, id + '.json'),
    JSON.stringify({ id, turns: [{ question: 'Как работает Modbus?', answer: 'Да' }] }),
  )
  const original = history(dir)
  const before = original.edit('/read', { id })
  original.close()
  const db = new DatabaseSync(join(dir, 'kepos.sqlite'))
  const snapshot = () => db.prepare('SELECT metadata,updated FROM chats').get()
  const old = snapshot()
  db.exec("UPDATE chats SET summary=json_remove(summary,'$.directions')")
  const upgraded = history(dir)
  assert.deepEqual(snapshot(), old)
  db.close()
  const auto = { goals: ['Образование'], areas: ['Электроника'] }
  assert.deepEqual(upgraded.sessions().chats[0].directions, auto)
  assert.deepEqual(upgraded.edit('/read', { id }), before)
  assert.throws(() => upgraded.edit('/directions', { id, value: {} }))
  upgraded.edit('/directions', { id, value: { goals: [], areas: ['Робототехника', ' робототехника '] } })
  upgraded.close()
  const restored = history(dir)
  assert.deepEqual(restored.sessions().chats[0].directions, {
    manual: true,
    goals: [],
    areas: ['Робототехника'],
  })
  assert.equal(restored.list()[0].directions, undefined)
  assert.doesNotMatch(
    JSON.stringify(restored.exportTree(id, { layout: 'lines', structure: 'topics' })),
    /Робототехника|directions/,
  )
  restored.edit('/directions', { id, value: null })
  assert.deepEqual(restored.sessions().chats[0].directions, auto)
  restored.close()
})
