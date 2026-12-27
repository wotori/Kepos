import test from 'node:test'
import assert from 'node:assert/strict'
import { chatDate, newestFirst } from '../src/owner/chronology'

const item = (id: string, createdAt?: number) => ({ id, createdAt, label: id, questions: 1, branches: [] })
test('local dates cross midnight and unknown starts sort last, independently of edit order', () => {
  const a = item('a', new Date(2026, 0, 1, 0, 0).getTime())
  const b = item('b', a.createdAt)
  const c = item('c', new Date(2025, 11, 31, 23, 59).getTime())
  assert.equal(chatDate(a).day, '01-01-2026')
  assert.equal(chatDate(a).time, '00:00')
  assert.equal(chatDate({ ...c, estimatedDate: true }).time, '≈ 23:59')
  assert.equal(chatDate(item('missing')).day, 'Без даты')
  assert.equal(chatDate(item('invalid', Number.NaN)).day, 'Без даты')
  const rows = [item('x'), b, item('y', Infinity), c, a]
  for (const order of [rows, [...rows].reverse()]) {
    assert.deepEqual(
      order.sort(newestFirst).map((row) => row.id),
      ['a', 'b', 'c', 'x', 'y'],
    )
  }
})
