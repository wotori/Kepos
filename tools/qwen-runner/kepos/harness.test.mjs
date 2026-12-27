import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../history.mjs'
import { modelRuntime } from './runtime.mjs'
import { workspace } from './workspace.mjs'
import { agentSettings, defaultAgent } from './strategy-settings.mjs'
import { candidate, harness } from './harness.mjs'

const example = 'а ты можешь создать файлик и туда положить игру в ~/game-of-life.py ?'
const bad = { status: 'failed', detail: 'Строка 2. NameError: private_source' }
const ok = { status: 'ok', detail: 'Программа завершилась с кодом 0.' }
const disabled = { status: 'unavailable', detail: 'Изолированный запуск недоступен.' }
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-task-'))
  const chats = history(dir)
  const files = workspace(dir, chats, dir)
  t.after(() => {
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const events = [],
    queries = [],
    durations = [],
    runs = []
  const controller = new AbortController()
  async function prepare({ question = example, target, choice, agent, answers = [], checks = [] } = {}) {
    const data = { id: '', branch: 'root', ...target, model: 'llama', question }
    const { messages, finish } = chats.begin(data)
    const intent = candidate(data)
    assert.ok(intent)
    const task = await harness({
      data,
      files,
      intent,
      agent: agentSettings(agent),
      messages,
      power: { mode: 'standard' },
      signal: controller.signal,
      emit: (event) => events.push(event),
      generate: async (model, prompt, signal, emit, limit, meter, schema) => {
        assert.equal(model, data.model)
        assert.equal(schema.additionalProperties, false)
        const plan = schema.properties.tool
        const request = prompt.at(-1).content
        queries.push(plan ? request : JSON.parse(request))
        const result = plan ? { tool: choice ?? intent.operation } : answers.shift()
        const raw = typeof result === 'string' ? result : JSON.stringify(result)
        emit(raw.slice(0, 4))
        emit(raw.slice(4))
        return { energy: { mode: 'standard', seconds: 2, samples: 3, tokens: 5 } }
      },
      check: async ({ source, checkSeconds }) => {
        durations.push(checkSeconds)
        runs.push(source)
        return checks.shift() ?? ok
      },
    })
    if (!task) return
    return () => {
      let result
      const saved = finish((branch) => {
        result = task.finish(branch)
        return result.text
      }, task.energy)
      return { ...result, ...saved }
    }
  }
  const send = async (params) => (await prepare(params))()
  return { dir, chats, files, events, queries, runs, durations, controller, prepare, send }
}

test('a private draft, repair and publication record only a short receipt, then edit from disk', async (t) => {
  const { prepare, send, dir, events, runs, queries, chats } = fixture(t)
  const first = 'print(private_source)',
    fixed = 'print(42)'
  const finish = await prepare({ answers: [{ source: first }, { source: fixed }], checks: [bad, ok] })
  const path = join(dir, 'game-of-life.py')
  assert.deepEqual(runs, [first, fixed])
  assert.equal(queries[2].source, first)
  assert.equal(queries[2].diagnostic, bad.detail)
  assert.equal(events.filter((e) => e.stage?.startsWith('Исправляю')).length, 1)
  assert.equal(existsSync(path), false)
  const receipt = finish()
  assert.match(receipt.text, /Создан.*исправлено.*кодом 0/i)
  assert.equal(receipt.energy.tokens, 15)
  assert.equal(readFileSync(path, 'utf8'), fixed)
  const target = { id: receipt.id, activeFile: receipt.activeFile }
  const read = () => chats.edit('/read', target).turns
  assert.equal(read()[0].answer, receipt.text)
  assert.doesNotMatch(JSON.stringify([events, receipt, read()]), /print\(|private_source/)
  const edit = await send({ target, question: 'Исправь ошибку', answers: [{ source: 'print(43)' }] })
  assert.equal(queries.at(-1).source, fixed)
  assert.match(edit.text, /Обновлён/)
  assert.equal(readFileSync(path, 'utf8'), 'print(43)')
  const after = { id: receipt.id, activeFile: edit.activeFile }
  const run = await send({ target: after, question: 'Запусти файл' })
  assert.match(run.text, /кодом 0/)
  assert.equal(runs.at(-1), 'print(43)')
  assert.match((await send({ target: after, question: 'Покажи файлы этой ветки' })).text, /game-of-life.py/)
  assert.equal(read().length, 4)
})

test('second failure stops without leaking code or overwriting the last good version', async (t) => {
  const { send, dir, runs, queries } = fixture(t)
  const target = await send({ answers: [{ source: 'print(1)' }] })
  const before = queries.length
  const result = await send({
    target,
    question: 'Исправь код',
    answers: [{ source: 'version 1' }, { source: 'version 2' }],
    checks: [bad, bad],
  })
  assert.equal(queries.length - before, 3)
  assert.deepEqual(runs, ['print(1)', 'version 1', 'version 2'])
  assert.match(result.text, /не изменены.*одной попытки.*NameError/)
  assert.doesNotMatch(result.text, /private_source|version/)
  assert.equal(readFileSync(join(dir, 'game-of-life.py'), 'utf8'), 'print(1)')
})

test('model can decline a proposed action but cannot request another tool, name or command', async (t) => {
  const { prepare, send, dir, runs, chats } = fixture(t)
  assert.equal(await prepare({ choice: 'chat' }), undefined)
  assert.equal(chats.list().length, 0)
  const declined = await send({ choice: 'shell' })
  assert.match(declined.text, /недоступное действие/)
  const wrong = { source: 'print(1)', name: 'other.py', command: 'echo test' }
  const malformed = await send({ answers: [wrong, wrong] })
  assert.match(malformed.text, /не изменены/)
  assert.deepEqual(runs, [])
  for (const name of ['other.py', 'game-of-life.py']) assert.equal(existsSync(join(dir, name)), false)
  assert.equal(candidate({ question: 'Как написать программу?' }), undefined)
  assert.equal(candidate({ question: 'Исправь код' }), undefined)
})

test('an explicit no-run request and an unavailable checker never imply successful execution', async (t) => {
  const { send, runs, files, dir } = fixture(t)
  const result = await send({
    question: 'Напиши программу на Python, но не запускай',
    answers: [{ source: 'print(1)' }],
  })
  assert.match(result.text, /Без запуска/)
  const target = { id: result.id, branch: 'root', activeFile: result.activeFile }
  const folder = files.request({ ...target, action: 'list' }).path
  assert.equal(readFileSync(join(folder, 'main.py'), 'utf8'), 'print(1)')
  assert.deepEqual(runs, [])
  const edit = await send({
    target,
    question: 'Поправь файл',
    answers: [{ source: 'print(2)' }],
    checks: [disabled],
  })
  assert.match(edit.text, /не изменены.*недоступен/)
  assert.equal(readFileSync(join(folder, 'main.py'), 'utf8'), 'print(1)')
  const created = await send({ answers: [{ source: 'print(3)' }], checks: [disabled] })
  assert.match(created.text, /Создан.*недоступен/)
  assert.equal(readFileSync(join(dir, 'game-of-life.py'), 'utf8'), 'print(3)')
})

test('stale turn guard and cancellation both precede publication', async (t) => {
  const { prepare, controller, dir, chats } = fixture(t)
  const { id } = chats.begin({ model: 'llama', question: 'start' }).finish('ok')
  const stale = await prepare({ target: { id }, answers: [{ source: 'print(1)' }] })
  chats.begin({ id, model: 'llama', question: 'concurrent' }).finish('ok')
  assert.throws(stale, /stale/)
  const cancelled = await prepare({ answers: [{ source: 'print(1)' }] })
  controller.abort()
  assert.throws(cancelled, { name: 'AbortError' })
  assert.equal(existsSync(join(dir, 'game-of-life.py')), false)
})

test('an exhausted budget stops before retrying a truncated file', async (t) => {
  const { send, runs, queries, dir } = fixture(t)
  const receipt = await send({ answers: ['{"source":"partial\n\n[Достигнут лимит ответа]'] })
  assert.match(receipt.text, /Не хватило токенов/)
  assert.equal(queries.length, 2)
  assert.deepEqual(runs, [])
  assert.equal(existsSync(join(dir, 'game-of-life.py')), false)
})

test('a local temporary conversation cannot trigger a tool from its question', async (t) => {
  const { files, events, dir, chats, controller } = fixture(t)
  const runtime = modelRuntime({
    chats,
    files,
    models: { stop() {} },
    generate: async (...args) => {
      assert.equal(args[6], undefined)
      args[3]('temporary answer')
    },
  })
  const response = await runtime.foreground(
    '/temporary',
    { model: 'llama', turns: [], question: example },
    controller.signal,
    () => (event) => events.push(event),
  )
  runtime.stop()
  assert.equal(response.streamed, true)
  assert.deepEqual(
    events.map((e) => e.text ?? e.id),
    ['temporary answer', 'temporary'],
  )
  assert.equal(chats.list().length, 0)
  assert.equal(existsSync(join(dir, 'game-of-life.py')), false)
})

test('a repair strategy passes the latest draft and diagnostic and stops immediately on success', async (t) => {
  const { send, events, queries, durations, runs, dir } = fixture(t)
  const variants = ['print(x)', 'print(y)', 'print(7)', 'print(8)']
  const receipt = await send({
    agent: { strategy: 'repair', maxRepairs: 5, checkSeconds: 3 },
    answers: variants.map((source) => ({ source })),
    checks: [bad, { ...bad, detail: 'new error' }, ok],
  })
  assert.deepEqual(runs, variants.slice(0, 3))
  assert.deepEqual(durations, [3, 3, 3])
  assert.equal(queries[3].source, variants[1])
  assert.equal(queries[3].diagnostic, 'new error')
  assert.match(receipt.text, /Исправлено с 2-й попытки/)
  assert.equal(readFileSync(join(dir, 'game-of-life.py'), 'utf8'), variants[2])
  assert.ok(events.some((e) => e.stage?.includes('2 из 5')))
})

test('a single attempt never repairs, the highest repair setting allows exactly six total attempts', async (t) => {
  for (const [strategy, limit] of [
    ['once', 1],
    ['repair', 6],
  ]) {
    const { send, queries, runs, dir } = fixture(t)
    const result = await send({
      agent: { strategy, maxRepairs: 5, checkSeconds: 1 },
      answers: Array(7).fill({ source: 'print(missing)' }),
      checks: Array(7).fill(bad),
    })
    assert.equal(runs.length, limit)
    assert.equal(queries.length, limit + 1)
    assert.match(result.text, /не прошла/)
    assert.equal(existsSync(join(dir, 'game-of-life.py')), false)
  }
})

test('untrusted agent settings are rejected before inference; chat never enters the harness', async (t) => {
  const { files, chats, controller, events } = fixture(t)
  const runtime = modelRuntime({
    chats,
    files,
    models: { stop() {} },
    generate: async (...args) => {
      assert.equal(args[6], undefined)
      args[3]('regular chat')
    },
  })
  const start = (agent, route = '/send') =>
    runtime.foreground(
      route,
      { question: example, model: 'llama', agent },
      controller.signal,
      () => (event) => events.push(event),
    )
  for (const agent of [
    null,
    {},
    { ...defaultAgent, strategy: './custom.mjs' },
    { ...defaultAgent, strategy: 'constructor' },
    { ...defaultAgent, command: 'anything' },
    { ...defaultAgent, checkSeconds: 4 },
    ...[0, -1, 6, 1.2, '1', Infinity].map((maxRepairs) => ({ ...defaultAgent, maxRepairs })),
  ]) {
    await assert.rejects(start(agent), /agent/)
  }
  assert.equal((await start(defaultAgent, '/temporary')).status, 403)
  assert.equal(events.length, 0)
  assert.equal((await start({ ...defaultAgent, strategy: 'chat' })).streamed, true)
  assert.equal(events.length, 2)
  assert.equal(events[0].text, 'regular chat')
  runtime.stop()
})
