import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspace } from './workspace.mjs'
import { history } from '../history.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-work-'))
  const chats = history(dir)
  t.after(() => {
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const files = workspace(dir, chats)
  const { id, turn } = chats.begin({ question: 'initial', model: 'llama' }).finish('initial answer')
  const target = { id, branch: 'root' }
  const create = {
    ...target,
    name: 'hello.js',
    version: null,
    action: 'save',
    source: 'let a = 1',
    confirm: true,
  }
  return { dir, chats, files, turn, target, create }
}

test('workspace rejects paths, unsafe files and links, including linked parent directories', (t) => {
  const { files, dir, create, target } = setup(t)
  for (const name of [
    '.env',
    '../e.js',
    '/tmp/f.js',
    'dir/f.py',
    '..',
    'a\nb.js',
    'a.command',
    'a.exe',
    'a.js/',
    'x.js\0',
  ])
    assert.ok(files.request({ ...create, name }).error)
  assert.ok(files.request({ ...create, branch: '../' }).error)
  assert.ok(files.request({ ...create, branch: 'missing' }).error)
  assert.ok(files.request({ ...create, confirm: false }).error)
  assert.ok(files.request({ ...create, source: 'a'.repeat(16385) }).error)
  const { path } = files.request({ ...target, action: 'list' })
  const outside = join(dir, 'other.txt')
  writeFileSync(outside, 'untouched')
  for (const [name, link] of [
    ['symbolic.js', symlinkSync],
    ['hard.js', linkSync],
  ]) {
    link(outside, join(path, name))
    assert.ok(files.request({ ...target, action: 'read', name }).error)
    assert.ok(files.request({ ...create, name }).error)
  }
  assert.equal(readFileSync(outside, 'utf8'), 'untouched')
  const next = setup(t)
  symlinkSync(dir, join(next.dir, 'files'))
  assert.ok(next.files.request(next.create).error)
  assert.ok(next.files.request({ ...next.target, action: 'list' }).error)
})

test('a branch reads only its own disk version and never runs the source or writes on generation', (t) => {
  const { files, chats, create, target, turn } = setup(t)
  const { path } = files.request({ ...target, action: 'list' })
  const filePath = join(path, create.name)
  assert.equal(existsSync(path), false)
  const { file } = files.request({
    ...create,
    source: 'throw Error("do not run")',
  })
  assert.ok(file.version)
  assert.ok(files.request(create).error)
  assert.ok(files.request({ ...create, version: file.version, source: 'const a = ;' }).error)
  assert.ok(files.request({ ...create, name: 'data.json', source: '{' }).error)
  const fork = chats.edit('/branch', {
    ...target,
    at: turn,
    side: 'answer',
    quote: 'initial',
    start: 0,
    question: 'more',
  })
  assert.deepEqual(files.request({ ...target, branch: fork.branch, action: 'list' }).names, [])
  assert.ok(
    files.request({
      ...target,
      branch: fork.branch,
      action: 'read',
      name: file.name,
    }).error,
  )
  writeFileSync(filePath, '// external edit')
  const data = { ...target, question: 'fix it', model: 'llama', file }
  const { messages, finish } = chats.begin(data)
  const snapshot = files.prepare(data, messages)
  assert.equal(JSON.parse(messages.at(-1).content).source, '// external edit')
  finish('suggestion')
  const saved = chats.edit('/read', target)
  assert.equal(saved.turns.at(-1).question, 'fix it')
  assert.ok(!JSON.stringify(saved).includes('external edit'))
  assert.ok(
    !JSON.stringify(chats.begin({ ...target, model: 'llama', question: 'normal' }).messages).includes(
      'external edit',
    ),
  )
  assert.equal(readFileSync(filePath, 'utf8'), '// external edit')
  assert.ok(files.request({ ...create, version: file.version }).error)
  assert.equal(files.request({ ...create, version: snapshot.version }).file.source, create.source)
})
