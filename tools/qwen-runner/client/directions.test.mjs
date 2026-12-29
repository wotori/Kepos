import { test } from 'node:test'
import assert from 'node:assert/strict'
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
