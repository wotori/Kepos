import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bookmarkPath, localBookmark, readBookmark } from './links.mjs'

const id = randomUUID()
test('bookmark serializes an allowlist and resolves legacy turns independently of the host', () => {
  const target = { id, branch: randomUUID(), turn: 't0', side: 'answer' }
  const path = bookmarkPath({ ...target, token: 'private', question: 'private', title: 'private' })
  assert.doesNotMatch(path, /private|#/)
  assert.deepEqual(localBookmark('http://127.0.0.1:54321' + path), target)
  assert.deepEqual(localBookmark('https://home.example.ts.net:8787' + path), target)
  assert.deepEqual(readBookmark('?chat=' + id), { id, branch: 'root' })
  assert.equal(bookmarkPath({ id: '', branch: 'root' }), '/')
})
test('bookmark rejects credentials, unsupported actions and invalid references', () => {
  const url = 'http://localhost:4173/?chat=' + id
  for (const suffix of [
    '#key',
    '&branch=../outside',
    '&token=anything',
    '&side=question',
    '&turn=x&side=bad',
    '&chat=' + id,
    '&view=guest',
    '&branch=',
  ]) {
    assert.equal(localBookmark(url + suffix), undefined)
  }
  for (const input of [
    '',
    'javascript:alert(1)',
    'https://example.invalid/?chat=../../file',
    'https://user:pass@example.invalid/?chat=' + id,
  ])
    assert.equal(localBookmark(input), undefined)
})

test('normal owner port is stable and a launch link cannot redirect the authenticated tab', async () => {
  const { ownerPort, launchAddress } = await import('./links.mjs')
  assert.equal(ownerPort(''), 8788)
  assert.equal(ownerPort('guest'), 0)
  assert.equal(ownerPort('math'), 0)
  assert.equal(ownerPort('', '8888'), 8888)
  assert.throws(() => ownerPort('', '../socket'))
  const session = 'http://127.0.0.1:8788/#private'
  const link = 'https://other.example.invalid/?chat=' + id
  assert.equal(launchAddress(session, link), 'http://127.0.0.1:8788/?chat=' + id + '&branch=root#private')
  assert.throws(() => launchAddress(session, link + '#other'))
})
