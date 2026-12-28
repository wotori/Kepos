import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  symlinkSync,
  renameSync,
  readdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { history } from '../history.mjs'
import { workspace, FileError } from './workspace.mjs'
import { taskBudget } from './task-budget.mjs'
import { checkFileSet } from './file-set-checks.mjs'
import { planFileSet, prepareFileSet, validFileNames } from './file-set.mjs'

const agent = {
  mode: 'agent',
  strategy: 'repair',
  maxRepairs: 1,
  checkSeconds: 2,
}
const selection = {
  question: 'Сделай два файла',
  model: 'llama',
  selection: agent,
  branch: 'root',
}
const names = ['main.py', 'helper.py']
const sources = {
  'main.py': 'from helper import a\nprint(a)\n',
  'helper.py': 'a = 1\n',
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'kepos-set-test-'))
  const chats = history(root)
  const files = workspace(root, chats, root)
  const id = chats.begin(selection).finish('first').id
  const data = { ...selection, id }
  t.after(() => {
    chats.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, chats, files, data, path: join(root, 'files', id, 'root') }
}
function model(callback, options = {}) {
  const calls = []
  const generate = async (id, prompt, signal, emit, limit, metrics, schema) => {
    const task = schema.properties.names ? { plan: true } : JSON.parse(prompt.at(-1).content)
    calls.push(task)
    const result = callback(task)
    emit(JSON.stringify(task.plan ? { names: result } : { source: result }))
    return {
      finishReason: 'stop',
      usage: { input: 100, output: 50, estimated: false },
    }
  }
  return {
    calls,
    budget: taskBudget({
      model: 'llama',
      generate,
      power: { limit: 1024 },
      ...options,
    }),
  }
}

test('planning is advisory and rejects duplicate, external and unsupported names', async () => {
  for (const list of [
    undefined,
    ['a.py'],
    ['one.js', 'ONE.JS'],
    ['a.js', 'a.js'],
    ['a.js', '~/a.js'],
    ['a.py', '../test.py'],
    ['/a.py', 'b.py'],
    ['a.py', 'nested/b.py'],
    ['a.txt', '.env'],
    ['note.md', 'a.command'],
    Array.from({ length: 7 }, (_, i) => 'n' + i + '.txt'),
  ]) {
    assert.equal(validFileNames(list), false)
    await assert.rejects(planFileSet({ data: selection, ...model(() => list) }), FileError)
  }
  const task = model(() => names)
  assert.deepEqual(await planFileSet({ data: selection, ...task }), names)
  assert.equal(task.budget.snapshot().calls, 1)
  assert.equal(task.budget.snapshot().parts, 0)
})

test('only explicit confirmed publish exposes an intact set, including for a new conversation', async (t) => {
  const { root, files, chats } = setup(t)
  const data = { ...selection, id: '' }
  const job = chats.begin(data)
  const dir = join(root, 'files', job.destination.id, 'root')
  const progress = []
  const task = model(({ file }) => sources[file])
  const stage = await prepareFileSet({
    files,
    data,
    ...task,
    names,
    emit: (event) => progress.push(event),
  })
  assert.equal(existsSync(dir), false)
  assert.equal(task.budget.snapshot().calls, 2)
  assert.deepEqual(
    stage.preview.files,
    names.map((name) => ({ name, before: null, after: sources[name] })),
  )
  assert.throws(() => (stage.preview.files[0].after = 'print(2)'), TypeError)
  assert.doesNotMatch(JSON.stringify(progress), /from helper/)
  assert.match(stage.preview.checks.join(' '), /Python/)
  const request = randomUUID()
  chats.tasks.prepare(request, job.destination, stage.preview.files)
  assert.deepEqual(
    chats.tasks.inspect(files)[0].files.map((row) => row.state),
    ['original', 'original'],
  )
  let receipts
  const saved = job.finish(
    (target) => {
      receipts = stage.publish(target)
      return 'Созданы файлы'
    },
    undefined,
    {
      mode: 'agent',
      outcome: 'completed',
      operation: 'files',
      check: 'skipped',
    },
    request,
  )
  for (const row of receipts) {
    files.bind({ ...job.destination, name: row.name }, saved.turn)
    assert.equal(readFileSync(join(dir, row.name), 'utf8'), sources[row.name])
    assert.equal(files.recoveryVersion({ ...job.destination, name: row.name }), row.version)
    assert.equal(files.currentReceipt(chats.edit('/read', job.destination), saved.turn, row.name), true)
  }
  assert.equal(chats.tasks.inspect(files).length, 0)
  assert.throws(() => stage.publish(job.destination), FileError)
  assert.deepEqual(readdirSync(join(root, 'files', saved.id)), ['root'])
})

test('a later edit receives only managed files and rechecks every version before its first write', async (t) => {
  const { files, chats, data, path, root } = setup(t)
  const initial = await prepareFileSet({
    files,
    data,
    names,
    ...model(({ file }) => sources[file]),
  })
  const saved = chats.begin(data).finish((target) => {
    initial.publish(target)
    return 'first set'
  })
  for (const name of names) files.bind({ ...data, name }, saved.turn)
  const task = model(({ source }) => source + '# edited\n')
  const update = await prepareFileSet({ files, data, names, ...task })
  assert.deepEqual(
    task.calls.map((row) => row.source),
    Object.values(sources),
  )
  writeFileSync(join(path, 'helper.py'), 'a = 42\n')
  assert.throws(() => update.publish(data), FileError)
  assert.equal(readFileSync(join(path, 'main.py'), 'utf8'), sources['main.py'])
  assert.equal(readFileSync(join(path, 'helper.py'), 'utf8'), 'a = 42\n')
  const afterRestart = workspace(root, chats)
  const denied = model(() => {
    throw Error('must not call model')
  })
  await assert.rejects(prepareFileSet({ files: afterRestart, data, names, ...denied }), FileError)
  assert.equal(denied.calls.length, 0)
})

test('a new external file or link after review cannot be overwritten', async (t) => {
  const { root, files, data, path } = setup(t)
  const draft = await prepareFileSet({
    files,
    data,
    names,
    ...model(({ file }) => sources[file]),
  })
  files.request({
    ...data,
    action: 'save',
    name: 'other.md',
    source: 'note',
    version: null,
    confirm: true,
  })
  const outside = join(root, 'private.md')
  writeFileSync(outside, 'secret')
  symlinkSync(outside, join(path, 'helper.py'))
  assert.throws(() => draft.publish(data), FileError)
  assert.throws(() => files.recoveryVersion({ ...data, name: 'helper.py' }), FileError)
  assert.equal(existsSync(join(path, 'main.py')), false)
  assert.equal(readFileSync(outside, 'utf8'), 'secret')
  assert.equal(
    files.recoveryVersion({ ...data, name: '~/private.md' }),
    createHash('sha256').update('secret').digest('hex'),
  )
  assert.throws(() => files.recoveryVersion({ ...data, name: '~/../private.md' }), FileError)
})

test('preflight recognizes replacement with identical bytes and never binds the wrong branch', async (t) => {
  const { files, chats, data, path } = setup(t)
  const stage = await prepareFileSet({
    files,
    data,
    names,
    ...model(({ file }) => sources[file]),
  })
  assert.throws(() => stage.publish({ ...data, branch: 'other' }), FileError)
  const saved = chats.begin(data).finish((target) => {
    stage.publish(target)
    return 'created'
  })
  for (const name of names) files.bind({ ...data, name }, saved.turn)
  const update = await prepareFileSet({
    files,
    data,
    names,
    ...model(({ source }) => source + '# edit\n'),
  })
  renameSync(join(path, 'helper.py'), join(path, 'original.py'))
  writeFileSync(join(path, 'helper.py'), sources['helper.py'])
  assert.throws(() => update.publish(data), FileError)
  assert.equal(readFileSync(join(path, 'main.py'), 'utf8'), sources['main.py'])
})

test('syntax and relative dependencies are checked without evaluating generated Python or JS', async (t) => {
  const { root } = setup(t)
  const sentry = join(root, 'must-not-exist')
  const signal = new AbortController().signal
  await checkFileSet(
    [
      {
        name: 'index.html',
        after: '<script type="module" src="./app.js"></script>',
      },
      {
        name: 'app.js',
        after:
          'import {writeFileSync} from "node:fs"; import "./lib.mjs";writeFileSync(' +
          JSON.stringify(sentry) +
          ',"!");',
      },
      { name: 'lib.mjs', after: 'export const ok=true' },
      {
        name: 'app.py',
        after: 'import pathlib\npathlib.Path(' + JSON.stringify(sentry) + ').write_text("!")',
      },
    ],
    signal,
  )
  assert.equal(existsSync(sentry), false)
  for (const [name, after] of [
    ['main.py', 'if x'],
    ['main.js', 'let x = ;'],
    ['main.py', 'import kepos_missing_dependency'],
    ['main.mjs', 'import "./missing.js";'],
    ['index.html', '<link href="other.css">'],
    ['config.json', '{'],
    ['style.css', '@import "../other.css"'],
    ['empty.md', ''],
  ])
    await assert.rejects(
      checkFileSet(
        [
          { name, after },
          { name: 'help.txt', after: 'text' },
        ],
        signal,
      ),
      FileError,
    )
})

test('repair targets the failed file only and shares the global budget', async (t) => {
  const { files, data, path } = setup(t)
  const task = model(({ file, diagnostic }) =>
    file === 'main.py' && !diagnostic ? 'if bad\n' : sources[file],
  )
  const result = await prepareFileSet({ files, data, names, ...task })
  assert.deepEqual(
    task.calls.map((row) => row.file),
    ['main.py', 'helper.py', 'main.py'],
  )
  assert.equal(task.budget.snapshot().repairs, 1)
  assert.equal(result.preview.files[0].after, sources['main.py'])
  assert.equal(existsSync(path), false)
  const limited = model(({ file }) => sources[file], { maxCalls: 1 })
  await assert.rejects(prepareFileSet({ files, data, names, ...limited }), /лимит вызовов/)
  assert.equal(existsSync(path), false)
})

test('once and cancellation never publish a partial set', async (t) => {
  const { files, data, path } = setup(t)
  const once = { ...data, selection: { ...agent, strategy: 'once' } }
  const bad = model(({ file }) => (file === 'helper.py' ? 'invalid!' : sources[file]))
  await assert.rejects(prepareFileSet({ files, data: once, names, ...bad }), FileError)
  assert.equal(bad.calls.length, 2)
  const controller = new AbortController()
  const interrupted = model(
    ({ file }) => {
      controller.abort()
      return sources[file]
    },
    { signal: controller.signal },
  )
  await assert.rejects(prepareFileSet({ files, data, names, ...interrupted }), /abort/i)
  assert.equal(interrupted.calls.length, 1)
  assert.equal(existsSync(path), false)
})

test('interruption between managed edits leaves a reconcilable journal and cannot silently retry', async (t) => {
  const { files, chats, data, path, root } = setup(t)
  const names = ['notes.md', 'details.txt']
  const initial = await prepareFileSet({ files, data, names, ...model(({ file }) => 'initial ' + file) })
  const saved = chats.begin(data).finish((target) => {
    initial.publish(target)
    return 'first set'
  })
  for (const name of names) files.bind({ ...data, name }, saved.turn)
  const staged = await prepareFileSet({ files, data, names, ...model(({ file }) => 'edited ' + file) })
  const task = chats.begin(data),
    request = randomUUID()
  chats.tasks.prepare(request, task.destination, staged.preview.files)
  const original = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (temp, dest) => {
    if (dest.endsWith('/details.txt')) throw Object.assign(Error('disk full'), { code: 'ENOSPC' })
    return original(temp, dest)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(
      () =>
        task.finish((target) => {
          staged.publish(target)
          return 'unreachable'
        }),
      { code: 'outcome_unknown' },
    )
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(readFileSync(join(path, 'notes.md'), 'utf8'), 'edited notes.md')
  assert.equal(readFileSync(join(path, 'details.txt'), 'utf8'), 'initial details.txt')
  assert.throws(() => staged.publish(data), FileError)
  const reader = history(root)
  try {
    const fresh = workspace(root, reader)
    assert.deepEqual(
      reader.tasks.inspect(fresh)[0].files.map((row) => row.state),
      ['published', 'original'],
    )
    assert.throws(() => fresh.action(data, { name: 'notes.md', operation: 'edit' }), FileError)
    writeFileSync(join(path, 'details.txt'), 'external version')
    assert.deepEqual(
      reader.tasks.inspect(fresh)[0].files.map((row) => row.state),
      ['published', 'different'],
    )
  } finally {
    reader.close()
  }
})
