import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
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

test('home creation requires a confirmed basename and never opens unrelated files', (t) => {
  const { dir, chats, create, target, turn } = setup(t)
  const home = mkdtempSync(join(dir, 'home-'))
  const files = workspace(dir, chats, home)
  const name = '~/example.py'
  const path = join(home, 'example.py')
  const data = { ...create, name, confirmHome: name, source: 'print(1)' }
  assert.ok(files.request({ ...data, confirmHome: undefined }).error)
  assert.ok(files.request({ ...data, confirm: false }).error)
  for (const bad of [
    '~/../example.py',
    '~/dir/example.py',
    '~/.example.py',
    '~/../.bashrc',
    '~/test.command',
    '~//test.py',
  ]) {
    assert.ok(files.request({ ...data, name: bad, confirmHome: bad }).error)
  }
  assert.ok(!existsSync(path))
  const outside = join(home, 'unrelated.py')
  writeFileSync(outside, 'do not send')
  for (const other of ['~/unrelated.py', '~/link.py']) {
    if (other.endsWith('link.py')) symlinkSync(outside, join(home, 'link.py'))
    const request = { ...data, name: other, confirmHome: other }
    assert.ok(files.request(request).error)
    assert.ok(files.request({ ...request, action: 'read' }).error)
    assert.ok(files.request({ ...request, version: 'existing' }).error)
    assert.throws(() => files.prepare({ ...target, file: { name: other, version: 'existing' } }, []))
  }
  assert.deepEqual(files.request({ ...target, action: 'list' }).names, [])
  const { file } = files.request(data)
  assert.equal(file.name, name)
  assert.equal(readFileSync(path, 'utf8'), 'print(1)')
  assert.ok(files.request(data).error)
  const other = chats.edit('/branch', {
    ...target,
    at: turn,
    side: 'answer',
    quote: 'initial',
    start: 0,
    question: 'more',
  })
  assert.ok(files.request({ ...target, branch: other.branch, name, action: 'read' }).error)
  assert.ok(workspace(dir, chats, home).request({ ...target, name, action: 'read' }).error)
  const updated = files.request({
    ...data,
    version: file.version,
    source: 'print(2)',
  }).file
  assert.equal(files.request({ ...target, name, action: 'read' }).file.source, 'print(2)')
  assert.ok(files.request({ ...data, version: file.version }).error)
  assert.equal(readFileSync(path, 'utf8'), 'print(2)')
  assert.equal(readFileSync(outside, 'utf8'), 'do not send')
  const replacement = join(home, 'replacement.py')
  writeFileSync(replacement, 'changed')
  renameSync(replacement, path)
  assert.ok(files.request({ ...target, name, action: 'read' }).error)
  assert.ok(files.request({ ...data, version: updated.version }).error)
  assert.equal(readFileSync(path, 'utf8'), 'changed')
})

test('an action can only update its own unchanged file in its originating branch', (t) => {
  const { target, files, chats } = setup(t)
  const name = 'main.py'
  const intent = { operation: 'create', name, explicit: true }
  const first = files.action(target, intent)
  const activeFile = first.commit(target, 'print(1)')
  assert.deepEqual(Object.keys(activeFile), ['name', 'version', 'command'])
  assert.equal(
    activeFile.command,
    "python3 '" + join(files.request({ ...target, action: 'list' }).path, name) + "'",
  )
  assert.throws(() => files.action(target, intent), /существует/)
  assert.equal(files.action(target, { ...intent, explicit: false }).name, 'main-2.py')
  const update = { operation: 'edit', name }
  const other = chats.begin({ question: 'other', model: 'llama' }).finish('ok')
  assert.throws(() => files.action({ ...target, id: other.id, activeFile }, update), /в этой ветке/)
  assert.throws(() => files.action({ ...target, activeFile: { name, version: 'old' } }, update), /изменился/)
  const task = files.action({ ...target, activeFile }, update)
  assert.doesNotThrow(() => task.assertCurrent())
  assert.equal(task.source, 'print(1)')
  assert.throws(() => task.commit({ ...target, id: other.id }, 'print(2)'), /изменился/)
  const path = join(files.request({ ...target, action: 'list' }).path, name)
  writeFileSync(path, 'user edit')
  assert.throws(() => task.assertCurrent(), /изменился/)
  assert.throws(() => task.commit(target, 'print(3)'), /изменился/)
  assert.throws(() => files.action(target, update), /изменился/)
  assert.equal(readFileSync(path, 'utf8'), 'user edit')
})

test('the command uses the published filename and quotes the whole workspace path', (t) => {
  const { dir, chats, target } = setup(t)
  const root = mkdtempSync(join(dir, "O'Brien $(test) "))
  const files = workspace(root, chats)
  const create = (name) => files.action(target, { operation: 'create', name }).commit(target, '1')
  const folder = files.request({ ...target, action: 'list' }).path
  const quoted = folder.replaceAll("'", "'\\''")
  assert.equal(create('script.mjs').command, "node '" + quoted + "/script.mjs'")
  assert.equal(create('script.mjs').command, "node '" + quoted + "/script-2.mjs'")
  assert.equal(create('notes.md').command, undefined)
  assert.equal(create('task.sh').command, undefined)
})

test('a home action never overwrites an unrelated file or a replacement with identical bytes', (t) => {
  const { dir, chats, target } = setup(t)
  const home = mkdtempSync(join(dir, 'home-'))
  const files = workspace(dir, chats, home)
  const name = '~/test.py',
    path = join(home, 'test.py')
  const make = () => files.action(target, { operation: 'create', name })
  const task = make()
  writeFileSync(path, 'user')
  assert.throws(() => task.commit(target, 'print(0)'), /уже есть/)
  assert.throws(make, /существует/)
  assert.equal(readFileSync(path, 'utf8'), 'user')
  renameSync(path, join(home, 'original.py'))
  const activeFile = make().commit(target, 'print(1)')
  assert.equal(activeFile.command, 'python3 ~/test.py')
  const edit = () => files.action({ ...target, activeFile }, { operation: 'edit' })
  const next = edit()
  assert.doesNotThrow(() => next.assertCurrent())
  const replacement = join(home, 'replacement.py')
  writeFileSync(replacement, 'print(1)')
  renameSync(replacement, path)
  assert.throws(() => next.assertCurrent(), /изменился/)
  assert.throws(edit, /изменился/)
  assert.throws(() => next.commit(target, 'print(2)'), /изменился/)
  assert.equal(readFileSync(path, 'utf8'), 'print(1)')
})

test('a reviewed custom location must be an existing unlinked subfolder inside home', (t) => {
  const { dir, chats, create } = setup(t)
  const home = mkdtempSync(join(dir, 'home-'))
  const folder = mkdtempSync(join(home, 'folder-'))
  const files = workspace(dir, chats, home)
  const save = (name) => files.request({ ...create, name, confirmHome: name })
  symlinkSync(folder, join(home, 'link'))
  assert.ok(save('~/link/test.js').error)
  assert.ok(save(join(dir, 'outside.js')).error)
  assert.ok(save('~' + folder.slice(home.length) + '/demo.js').file)
  assert.ok(save(join(folder, 'more.js')).file)
  assert.equal(readFileSync(join(folder, 'demo.js'), 'utf8'), create.source)
})
