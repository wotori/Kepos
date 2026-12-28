import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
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
    interactiveChecks = [],
    runs = []
  const controller = new AbortController()
  async function prepare({
    question = example,
    target,
    choice,
    planText,
    agent,
    answers = [],
    checks = [],
    stream,
  } = {}) {
    const data = { id: '', branch: 'root', ...target, model: 'llama', question }
    const { messages, finish } = chats.begin(data)
    const intent = candidate(data)
    assert.ok(intent)
    const task = await harness({
      data,
      files,
      intent,
      preview: planText !== undefined,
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
        const result = plan ? { tool: choice ?? intent.operation, plan: planText } : answers.shift()
        const raw = typeof result === 'string' ? result : (result.cut ?? JSON.stringify(result))
        if (!plan && stream) stream(raw, emit)
        else {
          emit(raw.slice(0, 4))
          emit(raw.slice(4))
        }
        return {
          finishReason: result.cut === undefined ? 'stop' : 'length',
          energy: { mode: 'standard', seconds: 2, samples: 3, tokens: 5 },
        }
      },
      check: async ({ source, checkSeconds, interactive }) => {
        interactiveChecks.push(interactive)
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
  return { dir, chats, files, events, queries, runs, durations, interactiveChecks, controller, prepare, send }
}

test('terminal game edits and launch checks keep the same file and interactive requirements', async (t) => {
  const { send, dir, queries, interactiveChecks, chats, events } = fixture(t)
  const question =
    'напиши мне мини змейку на питоне без зависимостей чтобы можно было в терминале прямо поиграть ~/snake-hi.py'
  const first = await send({ question, answers: [{ source: 'initial_game' }] })
  const edit = await send({
    target: first,
    question: 'А можешь доработать программу и добавить паузу на P?',
    answers: [{ source: 'updated_game' }],
  })
  assert.equal(queries.at(-1).source, 'initial_game')
  assert.equal(readFileSync(join(dir, 'snake-hi.py'), 'utf8'), 'updated_game')
  assert.equal(edit.activeFile.command, 'python3 ~/snake-hi.py')
  assert.notEqual(edit.activeFile.version, first.activeFile.version)
  await send({ target: edit, question: 'Запусти игру' })
  assert.deepEqual(interactiveChecks, [true, true, true])
  const declined = await send({ target: edit, question: 'Добавь счёт', choice: 'chat' })
  assert.match(declined.text, /не подтвердила/)
  const saved = chats.edit('/read', { id: first.id, branch: 'root' })
  assert.doesNotMatch(JSON.stringify([saved, events]), /initial_game|updated_game|python3 ~\//)
})

test('a pasted terminal failure and an informal feature request edit the same managed script', async (t) => {
  const { send, dir, queries, files, interactiveChecks } = fixture(t)
  const initial = `import curses
class Page:
    def clear_lines():
        pass
def main(screen):
    page = Page()
    page.clear_lines()
curses.wrapper(main)`
  const first = await send({
    question: 'Создай программу для просмотра текста в ~/demo.py без запуска',
    answers: [{ source: initial }],
  })
  const question = `Last login: Mon Dec 28 09:15:11 on ttys000
➜  ~ python3 ~/demo.py
Traceback (most recent call last):
  File "/Users/demo/demo.py", line 8, in <module>
    curses.wrapper(main)
  File "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/lib/python3.9/curses/__init__.py", line 94, in wrapper
    return func(stdscr, *args, **kwds)
  File "/Users/demo/demo.py", line 7, in main
    page.clear_lines()
TypeError: clear_lines() takes 0 positional arguments but 1 was given
➜  ~

и я бы жобавил чтобы он прокручивал страницу мгновенно по клику вниз когда я нажимаю`
  const target = { id: first.id, activeFile: first.activeFile }
  assert.equal(candidate({ ...target, question })?.operation, 'edit')
  const retry = { operation: 'create', name: '~/demo.py', explicit: true, run: true }
  assert.equal(candidate({ question }, undefined, retry).operation, 'edit')
  const fixed = initial.replace('def clear_lines()', 'def clear_lines(self)').replace(
    '    page.clear_lines()',
    `    page.clear_lines()
    if screen.getch() == curses.KEY_DOWN:
        screen.scrollok(True)
        screen.scroll()`,
  )
  const edited = await send({ target, question, answers: [{ source: fixed }] })
  assert.equal(edited.execution.outcome, 'completed')
  assert.equal(edited.execution.operation, 'edit')
  const draft = queries.at(-1)
  assert.doesNotMatch(queries.at(-2), /Last login|python3|TypeError|Applications/)
  assert.doesNotMatch(JSON.stringify(draft), /Last login|python3|Applications/)
  assert.deepEqual(interactiveChecks, [true])
  assert.equal(draft.file, '~/demo.py')
  assert.equal(draft.source, initial)
  assert.match(JSON.stringify(draft), /TypeError: clear_lines\(\) takes 0 positional arguments/)
  assert.match(draft.request, /по клику вниз/)
  assert.equal(edited.activeFile.command, 'python3 ~/demo.py')
  assert.notEqual(edited.activeFile.version, first.activeFile.version)
  assert.equal(readFileSync(join(dir, 'demo.py'), 'utf8'), fixed)

  // Neither the shell command nor the traceback may replace the active file.
  const unrelated = {
    id: edited.id,
    activeFile: edited.activeFile,
    question: question.replaceAll('demo.py', 'other.py'),
  }
  const generate = t.mock.fn()
  const denied = await harness({
    data: unrelated,
    intent: candidate(unrelated),
    files,
    power: {},
    emit() {},
    generate,
  })
  assert.equal(denied.finish().execution.outcome, 'needs_input')
  assert.equal(generate.mock.callCount(), 0)
  assert.equal(readFileSync(join(dir, 'demo.py'), 'utf8'), fixed)
  assert.equal(existsSync(join(dir, 'other.py')), false)
})

test('a traceback without file access asks to reconnect and never generates a replacement', async (t) => {
  const { send, queries, dir } = fixture(t)
  const question = [
    '➜  ~ python3 ~/demo.py',
    'Traceback (most recent call last):',
    '  File "/Users/demo/demo.py", line 7, in main',
    '    screen.refresh()',
    'TypeError: refresh() takes 0 positional arguments but 1 was given',
    '➜  ~',
    'Исправь и добавь паузу',
  ].join('\n')
  writeFileSync(join(dir, 'demo.py'), 'untouched')
  const result = await send({ question })
  assert.equal(result.execution.outcome, 'needs_input')
  assert.equal(result.execution.operation, 'edit')
  assert.match(result.text, /Подключить файл/)
  assert.equal(queries.length, 1)
  assert.equal(readFileSync(join(dir, 'demo.py'), 'utf8'), 'untouched')
})

test('only this host can resume a failed creation, with current user intent and no overwrite', async (t) => {
  const { files, dir, chats, controller } = fixture(t)
  const calls = []
  const runtime = modelRuntime({
    chats,
    files,
    models: { stop() {} },
    generate: async (_model, messages, _signal, emit, _limit, _meter, schema) => {
      assert.ok(schema, 'a file follow-up must not fall through to a streaming answer')
      if (schema.properties.tool) {
        emit(JSON.stringify({ tool: schema.properties.tool.enum[1] }))
      } else {
        calls.push(JSON.parse(messages.at(-1).content))
        emit(JSON.stringify({ source: calls.length === 1 ? '' : 'paused_game' }))
      }
    },
  })
  t.after(() => runtime.stop())
  async function submit(question, id = '') {
    const events = []
    const response = await runtime.foreground(
      '/turn',
      {
        protocol: 1,
        requestId: randomUUID(),
        id,
        branch: 'root',
        model: 'llama',
        thinking: false,
        selection: { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 2 },
        question,
      },
      controller.signal,
      () => (e) => events.push(e),
    )
    assert.ok(response.streamed)
    assert.doesNotMatch(JSON.stringify(events), /paused_game|retry"/)
    return { text: events.find((e) => e.text).text, ...events.at(-1) }
  }
  const first = await submit('Создай змейку на Python в ~/snake-hi.py без запуска')
  assert.match(first.text, /Попробуй ещё раз/)
  assert.ok(!existsSync(join(dir, 'snake-hi.py')))
  const imported = chats.importTree(chats.exportTree(first.id))
  const denied = await submit('Попробуй ещё раз', imported.id)
  assert.match(denied.text, /Нет активного файла/)
  assert.equal(calls.length, 1)
  const done = await submit('Доработай программу, добавь паузу', first.id)
  assert.match(done.text, /Создан.*Без запуска/)
  assert.match(calls.at(-1).request, /добавь паузу/)
  assert.equal(readFileSync(join(dir, 'snake-hi.py'), 'utf8'), 'paused_game')
  assert.equal(runtime.resumeFile(chats.edit('/read', { id: imported.id }), done.turn), undefined)
  assert.deepEqual(runtime.resumeFile(chats.edit('/read', { id: first.id }), done.turn), done.activeFile)
  assert.equal(candidate({ question: 'Попробуй ещё раз' }), undefined)
  calls.length = 0
  const pending = await submit('Создай программу в ~/other.py')
  writeFileSync(join(dir, 'other.py'), 'mine')
  assert.match((await submit('Повтори', pending.id)).text, /уже существует/)
  assert.equal(readFileSync(join(dir, 'other.py'), 'utf8'), 'mine')
})

test('terminal exceptions keep their class and line but never display the source', async (t) => {
  const { send } = fixture(t)
  for (const name of ['_curses.error', 'termios.error']) {
    const saved = await send({
      agent: { ...defaultAgent, strategy: 'once' },
      answers: [{ source: 'private_source' }],
      checks: [{ status: 'failed', detail: 'Строка 16. ' + name + ': private_source' }],
    })
    assert.ok(saved.text.includes('Строка 16. ' + name))
    assert.doesNotMatch(saved.text, /private_source/)
  }
})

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
  assert.deepEqual(receipt.execution, {
    mode: 'agent',
    operation: 'create',
    outcome: 'completed',
    check: 'passed',
  })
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
  assert.deepEqual(run.execution, { mode: 'agent', operation: 'run', outcome: 'completed', check: 'passed' })
  assert.match(run.text, /кодом 0/)
  assert.equal(runs.at(-1), 'print(43)')
  const listing = await send({ target: { id: after.id }, question: 'Покажи файлы этой ветки' })
  assert.deepEqual(listing.execution, { mode: 'agent', operation: 'list', outcome: 'completed' })
  assert.match(listing.text, /game-of-life.py/)
  assert.equal(read().length, 4)
})

test('private generation emits only throttled counts, with a fresh counter on repair', async (t) => {
  const { send, events } = fixture(t)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const first = { source: 'print(private_source)' }
  const fixed = { source: 'print("Привет 🌱")' }
  await send({
    answers: [first, fixed],
    checks: [bad, ok],
    stream(raw, emit) {
      emit(raw.slice(0, 4))
      now += 249
      emit(raw.slice(4, 10))
      now++
      emit(raw.slice(10, 12))
      emit(raw.slice(12))
    },
  })
  const progress = (draft) => [
    { characters: 4 },
    { characters: 12 },
    { characters: [...JSON.stringify(draft)].length },
  ]
  assert.deepEqual(
    events.filter((e) => !e.budget),
    [
      { stage: 'Определяю действие…' },
      { stage: 'Готовлю файл · ~/game-of-life.py' },
      ...progress(first),
      { stage: 'Проверяю запуск · ~/game-of-life.py' },
      { stage: 'Исправляю · 1 из 1 · ~/game-of-life.py' },
      ...progress(fixed),
      { stage: 'Проверяю запуск · ~/game-of-life.py' },
      { stage: 'Сохраняю · ~/game-of-life.py' },
    ],
  )
})

test('the plan is a display-only label and cannot change the selected action or reach future turns', async (t) => {
  const { send, prepare, events, queries, chats, dir } = fixture(t)
  const planText = 'Сохраню другой файл.'
  const saved = await send({ planText, answers: [{ source: 'print(4)' }] })
  const progress = events.filter((e) => !e.budget)
  assert.deepEqual(progress[1], { plan: planText })
  assert.ok(progress[2].stage.startsWith('Готовлю файл'))
  assert.equal(queries[1].file, '~/game-of-life.py')
  assert.ok(!JSON.stringify(queries).includes(planText))
  assert.equal(readFileSync(join(dir, 'game-of-life.py'), 'utf8'), 'print(4)')
  assert.ok(!JSON.stringify(chats.edit('/read', { id: saved.id, branch: 'root' })).includes(planText))
  events.length = 0
  await prepare({ planText, choice: 'chat' })
  assert.deepEqual(
    events.filter((e) => !e.budget),
    [{ stage: 'Определяю действие…' }],
  )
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
  assert.deepEqual(result.execution, { mode: 'agent', operation: 'edit', outcome: 'failed', check: 'failed' })
  assert.match(result.text, /не изменены.*одной попытки.*NameError/)
  assert.doesNotMatch(result.text, /private_source|version/)
  assert.equal(readFileSync(join(dir, 'game-of-life.py'), 'utf8'), 'print(1)')
})

test('model can decline a proposed action but cannot request another tool, name or command', async (t) => {
  const { prepare, send, dir, runs, chats } = fixture(t)
  const veto = await prepare({ choice: 'chat' })
  assert.equal(chats.list().length, 0)
  assert.deepEqual(veto().execution, { mode: 'agent', outcome: 'needs_input' })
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
  assert.deepEqual(edit.execution, {
    mode: 'agent',
    operation: 'edit',
    outcome: 'failed',
    check: 'unavailable',
  })
  assert.match(edit.text, /не изменены.*недоступен/)
  assert.equal(readFileSync(join(folder, 'main.py'), 'utf8'), 'print(1)')
  const created = await send({ answers: [{ source: 'print(3)' }], checks: [disabled] })
  assert.deepEqual(created.execution, {
    mode: 'agent',
    operation: 'create',
    outcome: 'completed',
    check: 'unavailable',
  })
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
  const { send, runs, queries, dir, events } = fixture(t)
  const partial = '{"source":"partial'
  const receipt = await send({
    answers: [{ cut: partial }],
    stream(raw, emit) {
      emit(raw)
    },
  })
  assert.deepEqual(
    events.filter((e) => 'characters' in e),
    [{ characters: partial.length }],
  )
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
    { ...defaultAgent, thinking: 'true' },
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

const truncated = (source) => ({ cut: JSON.stringify({ source }).slice(0, -2) })

test('fresh workers receive the task, declarations and a bounded tail, never an unfinished line', async (t) => {
  const { send, runs, queries, dir, events, chats } = fixture(t)
  const question = 'а мини таймер можешь сделать в ~/demo.py ? тоже пускай на питоне будет'
  const first = 'def seconds():\n    return 42\n' + '# private line\n'.repeat(220)
  const second = 'label = "time"\n'
  const final = 'print(label, seconds())\n'
  const result = await send({
    question,
    answers: [truncated(first + 'BROKEN'), truncated(second + 'unfinished'), { source: final }],
  })
  assert.equal(queries.length, 4)
  assert.equal(queries[2].request, question)
  assert.match(queries[2].checkpoint.outline, /def seconds/)
  assert.ok(queries[2].checkpoint.tail.length <= 2000)
  assert.ok(queries[3].checkpoint.tail.endsWith(second))
  assert.doesNotMatch(JSON.stringify(queries), /BROKEN|unfinished/)
  assert.deepEqual(runs, [first + second + final])
  assert.equal(readFileSync(join(dir, 'demo.py'), 'utf8'), runs[0])
  assert.equal(result.energy.tokens, 20)
  assert.equal(events.filter((e) => e.stage?.startsWith('Контекст сжат')).length, 2)
  assert.doesNotMatch(JSON.stringify(events), /private line|label =/)
  assert.doesNotMatch(
    JSON.stringify(chats.edit('/read', { id: result.id, branch: 'root' })),
    /private line|label =/,
  )
})

test('continuations are bounded and never run or save truncated or repeated output', async (t) => {
  for (const [parts, agent, expected] of [
    [['a', 'b', 'c', 'd', 'e'], defaultAgent, 4],
    [['x', 'x'], defaultAgent, 2],
    [['a', 'b'], { ...defaultAgent, strategy: 'once' }, 1],
  ]) {
    const { send, runs, queries, dir } = fixture(t)
    const result = await send({ agent, answers: parts.map((x) => truncated('print("' + x + '")\n')) })
    assert.match(result.text, /Файлы не изменены/)
    assert.equal(queries.length, expected + 1)
    assert.deepEqual(runs, [])
    assert.equal(existsSync(join(dir, 'game-of-life.py')), false)
  }
})

test('repairs operate on the whole assembled file and can continue their own draft', async (t) => {
  const { send, runs, queries } = fixture(t)
  const answers = [
    truncated('a = 1\nprint('),
    { source: 'print(b)' },
    truncated('b = 2\nprin'),
    { source: 'print(b)' },
  ]
  await send({ answers, checks: [bad, ok] })
  assert.deepEqual(runs, ['a = 1\nprint(b)', 'b = 2\nprint(b)'])
  assert.equal(queries[4].source, runs[0])
  assert.equal(queries[4].diagnostic, bad.detail)
})

test('cancel during handoff or exceed the total file limit without publishing a prefix', async (t) => {
  const { send, queries, runs, controller, dir } = fixture(t)
  const result = await send({ answers: [truncated('#\n'.repeat(8000)), { source: '#'.repeat(400) }] })
  assert.match(result.text, /16 384/)
  let parts = 0
  await assert.rejects(
    send({
      answers: [truncated('x = 1\n'), { source: 'print(x)' }],
      stream(raw, emit) {
        emit(raw)
        if (++parts === 2) controller.abort()
      },
    }),
    { name: 'AbortError' },
  )
  assert.equal(queries.length, 6)
  assert.deepEqual(runs, [])
  assert.equal(existsSync(join(dir, 'game-of-life.py')), false)
})
