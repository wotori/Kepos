import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../history.mjs'
import { workspace } from './workspace.mjs'

const name = '~/timer.py'
const source = 'import curses\nprint(123)\n'
const failure = { mode: 'agent', outcome: 'needs_input' }
const trace = `➜  ~ python3 ~/timer.py
Traceback (most recent call last):
  File "/Users/demo/timer.py", line 7, in main
    page.clear_lines()
TypeError: clear_lines() takes 0 positional arguments but 1 was given
➜  ~`
const question = trace + '\n\nи я бы добавил переключение по стрелке вниз'

// Always use the injected picker, including cancellation/error cases.
function setup(t, pick = async (path) => path) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kepos-choose-')))
  const home = mkdtempSync(join(dir, 'home-'))
  const path = join(home, 'timer.py')
  writeFileSync(path, source)
  const chats = history(dir)
  t.after(() => {
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id, turn } = chats.begin({ question, model: 'local' }).finish('error', undefined, failure)
  const target = { id, branch: 'root' }
  const request = { ...target, turn, action: 'chooseProgram' }
  const seen = []
  const start = () =>
    workspace(dir, chats, home, (expected) => {
      seen.push(expected)
      return pick(expected)
    })
  return { chats, files: start(), start, target, request, path, seen }
}

test('a failed local traceback can reconnect only the chosen script, scoped to this branch and session', async (t) => {
  const { chats, files, start, target, request, path, seen } = setup(t)
  const intent = { name, operation: 'edit' }
  const read = { ...target, action: 'read', name }
  assert.ok(files.request(read).error)
  assert.throws(() => files.action(target, intent))
  const { file } = await files.request(request)
  assert.deepEqual(seen, [path])
  assert.deepEqual(file, { name, version: files.request(read).file.version, managed: true, source: null })
  assert.match(file.version, /^[a-f0-9]{64}$/)
  const opened = files.action({ ...target, activeFile: file }, intent)
  assert.equal(files.sameHomeFile(path, name), true)
  assert.equal(files.sameHomeFile('/Users/other/timer.py', name), false)
  assert.equal(files.sameHomeFile('timer.py', name), false)
  assert.equal(opened.source, source)
  assert.equal(opened.interactive, true)
  assert.equal(readFileSync(path, 'utf8'), source)
  assert.ok(start().request(read).error)
  const fork = chats.edit('/branch', {
    ...target,
    at: request.turn,
    side: 'answer',
    quote: 'error',
    start: 0,
    question: 'new branch',
  })
  assert.ok(files.request({ ...read, branch: fork.branch }).error)
  assert.ok((await files.request({ ...request, branch: fork.branch })).error)
  assert.deepEqual(seen, [path])
  const next = opened.commit(target, 'print(456)')
  assert.equal(readFileSync(path, 'utf8'), 'print(456)')
  assert.notEqual(next.version, file.version)
  assert.throws(() => files.action({ ...target, activeFile: file }, intent))
  assert.throws(() => opened.commit(target, 'print(789)'))
})

test('no path, bytes, version, ordinary chat, completed task, or bare diagnostic opens a picker', async (t) => {
  const { chats, files, request, seen, target } = setup(t)
  for (const extra of [
    { name },
    { source },
    { version: null },
    { path: '/tmp/other.py' },
    { turn: 'unknown' },
  ])
    assert.ok((await files.request({ ...request, ...extra })).error)
  for (const [text, execution] of [
    [question, undefined],
    [question, { mode: 'chat', outcome: 'completed' }],
    [question, { mode: 'agent', outcome: 'completed', operation: 'edit' }],
    [question, { mode: 'agent', outcome: 'failed' }],
    [trace, failure],
    ['Исправь файл ~/timer.py', failure],
    [question.replace('~/timer.py', '~/other.py'), failure],
    [question.replace('~/timer.py', '/Users/demo/timer.py'), failure],
  ]) {
    const { turn } = chats
      .begin({ ...target, question: text, model: 'local' })
      .finish('answer', undefined, execution)
    assert.ok((await files.request({ ...request, turn })).error)
  }
  assert.deepEqual(seen, [])
})

test('cancel, failure and a different selection leave the file inaccessible and release the picker', async (t) => {
  const picks = [
    () => '',
    () => {
      throw Error('private error')
    },
    (path) => path + '.py',
    (path) => path,
  ]
  const { files, target, request } = setup(t, (path) => picks.shift()(path))
  for (const expected of [/отменён/, /окно выбора/, /именно файл/]) {
    assert.match((await files.request(request)).error, expected)
    assert.ok(files.request({ ...target, action: 'read', name }).error)
  }
  assert.ok((await files.request(request)).file)
})

test('unsafe links, oversized, empty and binary files cannot be authorized by selecting them', async (t) => {
  for (const fixture of [symlinkSync, linkSync, 'x'.repeat(16385), '  ', 'text\x00', Buffer.from([255])]) {
    const { files, path, request, target } = setup(t)
    if (typeof fixture === 'function') {
      renameSync(path, path + '.original')
      fixture(path + '.original', path)
    } else writeFileSync(path, fixture)
    assert.ok((await files.request(request)).error)
    assert.ok(files.request({ ...target, action: 'read', name }).error)
  }
})

test('a second picker, replacement during selection or a changed branch cannot race the grant', async (t) => {
  for (const change of ['file', 'branch', 'turn']) {
    const pending = Promise.withResolvers()
    const { files, chats, request, path, target, seen } = setup(t, () => pending.promise)
    const wait = files.request(request)
    assert.ok((await files.request(request)).error)
    assert.deepEqual(seen, [path])
    if (change === 'file') {
      renameSync(path, path + '.old')
      writeFileSync(path, source)
    } else {
      chats.begin({ ...target, question: 'other', model: 'local' }).finish('reply')
      if (change === 'turn')
        chats.edit('/delete-turn', { ...target, turn: request.turn, confirm: true, last: false, notes: [] })
    }
    pending.resolve(path)
    assert.ok((await wait).error)
    assert.ok(files.request({ ...target, action: 'read', name }).error)
  }
})

test('deleting the original failed turn revokes later edits and prevents in-flight replacement', async (t) => {
  const { chats, files, request, path, target } = setup(t)
  const { file } = await files.request(request)
  const editing = files.action({ ...target, activeFile: file }, { operation: 'edit' })
  const revised = 'print(234)'
  editing.commit(target, revised)
  const { turn } = chats.begin({ ...target, question: 'edit', model: 'local' }).finish('reply')
  files.bind({ ...target, name }, turn)
  const inflight = files.action(target, { operation: 'edit', name })
  const view = chats.edit('/delete-turn', {
    ...target,
    turn: request.turn,
    confirm: true,
    last: false,
    notes: [],
  })
  files.prune(target.id, view)
  assert.ok(files.request({ ...target, action: 'read', name }).error)
  assert.throws(() => inflight.commit(target, 'print(123)'))
  assert.equal(readFileSync(path, 'utf8'), revised)
})
