import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../history.mjs'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-projects-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('project folders survive restarts and stay out of inference and shared trees', (t) => {
  const dir = temp(t)
  const a = history(dir)
  const { project } = a.project({ action: 'create', name: '  Private    Work  ' })
  const b = history(dir)
  assert.deepEqual(b.sessions().projects, [{ id: project.id, name: 'Private Work' }])
  assert.throws(() => b.project({ action: 'create', name: 'private work' }))
  assert.throws(() => b.project({ action: 'create', name: '  ' }))
  assert.throws(() => b.begin({ project: 'missing', question: 'ignored', model: 'demo' }))
  const run = b.begin({ project: project.id, question: 'Where?', model: 'demo' })
  const { id, turn } = run.finish('Here')
  a.begin({ project: project.id, question: 'different chat', model: 'demo' }).finish('different answer')
  const fork = a.edit('/branch', {
    id,
    branch: 'root',
    at: turn,
    side: 'answer',
    start: 0,
    quote: 'Here',
    title: 'More',
  })
  const request = b.begin({ id, branch: fork.branch, question: 'Why?', model: 'demo' })
  assert.doesNotMatch(JSON.stringify(request.messages), /different|Private Work|project/)
  request.finish('Because')
  assert.doesNotMatch(JSON.stringify(a.exportTree(id)), /Private Work|project/)
  assert.ok(a.sessions().chats.every((c) => c.project === project.id))
  a.project({ action: 'rename', id: project.id, name: 'Updated' })
  assert.equal(b.sessions().projects[0].name, 'Updated')
  b.project({ action: 'move', chat: id, id: '' })
  assert.equal(a.sessions().chats.find((c) => c.id === id).project, undefined)
  assert.throws(() => b.project({ action: 'move', chat: id, id: 'missing' }))
  b.project({ action: 'move', chat: id, id: project.id })
  const before = a.graph(id, true)
  a.project({ action: 'remove', id: project.id })
  assert.deepEqual(b.graph(id, true), before)
  assert.deepEqual(b.sessions().projects, [])
  assert.ok(b.sessions().chats.every((c) => !c.project))
  assert.equal(b.edit('/read', { id, branch: fork.branch }).turns.at(-1).answer, 'Because')
  b.project({ action: 'create', name: 'Updated' })
  assert.ok(a.sessions().chats.every((c) => !c.project))
})

test('a linked legacy catalog aborts migration without overwriting its target', (t) => {
  const dir = temp(t)
  const outside = join(dir, 'other')
  writeFileSync(outside, '[]')
  symlinkSync(outside, join(dir, 'projects'))
  assert.throws(() => history(dir), /реестр проектов/)
  assert.equal(readFileSync(outside, 'utf8'), '[]')
})
