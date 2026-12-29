// Manual comparison through the actual Rust owner. Only the model adapter
// is substituted. Every trial has its own disposable profile and demo.py.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { browser, records } from './fixtures/browser.mjs'
import { localModel, localRequest } from '../../qwen-runner/local.mjs'
import { editProfiles } from '../../qwen-runner/client/strategy-settings.mjs'
const synthetic = process.env.KEPOS_BENCH_FIXTURE === '1'
const name = process.env.KEPOS_BENCH_MODEL || 'gemma4:26b'
const running = synthetic ? { models: [] } : await localRequest('/api/ps')
if (running.models.length) throw Error('Ollama занята. Завершите работу с загруженными моделями.')
const source =
  'def tick(board):\n    return board.move(1)\n\n' +
  '# extended notes\n'.repeat(104) +
  'class Board:\n    def move(self, n):\n        return n + 4\n'
const expected = source.replace('n + 4', 'n + 5')
const question =
  'Исправь demo.py без запуска. Найди определение метода move и в нём замени прибавление 4 на прибавление 5. Остальное сохрани точно.'
const single = { id: 'definition', source, expected, question }
const distantSource = 'START_SPEED = 4\n' + '# other settings\n'.repeat(104) + 'MAX_SPEED = 8\n'
const distant = {
  id: 'distant',
  source: distantSource,
  expected: distantSource
    .replace('START_SPEED = 4', 'START_SPEED = 5')
    .replace('MAX_SPEED = 8', 'MAX_SPEED = 10'),
  question:
    'Исправь demo.py без запуска. Сначала замени START_SPEED = 4 на START_SPEED = 5, затем найди MAX_SPEED в конце файла и замени MAX_SPEED = 8 на MAX_SPEED = 10. Остальное сохрани точно.',
}
const behaviorSource =
  'def bonus(n):\n    return n + 4\n\n' +
  '# other functions\n'.repeat(100) +
  'def scale(n):\n    return n * 2\n'
const behavior = {
  id: 'requirements',
  source: behaviorSource,
  expected: behaviorSource.replace('n + 4', 'n + 5').replace('n * 2', 'n * 3'),
  question:
    'Исправь demo.py без запуска. В функции bonus прибавляй к аргументу пять вместо четырёх. В функции scale умножай аргумент на три вместо двух. Сохрани форматирование.',
}
let identity
function pin(id) {
  identity ??= id
  if (identity !== id) throw Error('Модель изменилась во время сравнения.')
}

async function trial(editProfile, editReview, inject, scenario = single) {
  const { question, source, expected } = scenario
  const home = mkdtempSync('/tmp/kp-')
  let remembered = 0,
    assessments = 0
  const start = performance.now()
  let output,
    injected = false,
    fault
  let calls = 0,
    input = 0,
    tokens = 0
  async function generate(_, messages, signal, emit, limit, meter, schema) {
    try {
      if (!schema && limit === 32) return emit('Тест редактора')
      calls++
      if (synthetic) {
        if (schema.properties.tool) emit(JSON.stringify({ tool: 'edit' }))
        else if (schema.properties.source) emit(JSON.stringify({ source: expected }))
        else if (schema.properties.action) {
          const { window } = JSON.parse(messages.at(-1).content)
          emit(
            JSON.stringify(
              window.text.includes('n + 4')
                ? {
                    action: 'replace_exact',
                    old: 'n + 4',
                    new: 'n + 5',
                    start: 0,
                    end: 0,
                  }
                : { action: 'finish', old: '', new: '', start: 0, end: 0 },
            ),
          )
        } else emit('{}')
        return
      }
      const flags = await localModel(name, signal, pin)
      if (schema.properties.goal_1) assessments++
      if (schema.properties.action && JSON.parse(messages.at(-1).content).memory?.recent?.length) remembered++
      const response = await localRequest(
        '/api/chat',
        {
          model: name,
          messages: messages,
          stream: false,
          keep_alive: '15s',
          format: schema,
          options: { temperature: 0, num_ctx: 8192, num_predict: limit },
          ...flags,
        },
        90000,
        signal,
      )
      input += response.prompt_eval_count ?? 0
      tokens += response.eval_count ?? 0
      let { content } = response.message
      if (inject && !injected && schema.properties.action) {
        const step = JSON.parse(content)
        if (
          step.action === 'replace_exact' &&
          step.old &&
          source.includes(step.old) &&
          source.replace(step.old, () => step.new) === expected &&
          step.new.includes('5')
        ) {
          const wrong = step.new.replace('5', '6')
          if (source.replace(step.old, () => wrong) === source.replace('n + 4', 'n + 6')) {
            step.new = wrong
            content = JSON.stringify(step)
            injected = true
          }
        }
      }
      emit(content)
      return {
        finishReason: response.done_reason,
        usage: {
          input: response.prompt_eval_count,
          output: response.eval_count,
          estimated: false,
        },
      }
    } catch (error) {
      fault ??= error
      throw error
    }
  }
  let app, db, receipt
  try {
    app = await browser(home, generate, false, false, { review: editReview })
    db = records(home)
    const id = randomUUID()
    const model = 'ollama:fixture',
      branch = 'root'
    db.save({
      id,
      title: 'Test',
      createdAt: Date.now(),
      turns: [{ id: 't0', branch, question: 'Demo', answer: 'OK', model }],
      notes: [],
      branches: [],
    })
    const root = { id, branch, name: 'demo.py' }
    const [{ file }] = await app.post('/files', {
      ...root,
      action: 'save',
      source,
      version: null,
      confirm: true,
    })
    const events = await app.post('/turn', {
      model,
      id,
      branch,
      question,
      path: ['t0'],
      protocol: 1,
      requestId: randomUUID(),
      thinking: false,
      selection: {
        mode: 'agent',
        editProfile,
        strategy: 'repair',
        maxRepairs: 1,
        checkSeconds: 2,
        target: { name: file.name, version: file.version },
      },
    })
    if (fault) throw fault
    receipt = events.at(-1)
    if (!receipt.execution) throw Error('Нет подтверждения результата')
    const [{ file: after }] = await app.post('/files', {
      ...root,
      action: 'read',
    })
    if (file.version !== after.version) output = after.source
  } finally {
    db?.close()
    await app?.stop()
    rmSync(home, { recursive: true, force: true })
  }
  const result =
    inject && !injected
      ? 'not exercised'
      : output === expected
        ? 'exact'
        : output === undefined
          ? 'stopped'
          : 'wrong'
  return {
    scenario: scenario.id,
    remembered,
    assessments,
    editProfile,
    review: editReview ?? 'off',
    inject,
    injected,
    result,
    outcome: receipt.execution.outcome,
    calls,
    input,
    tokens,
    ms: Math.round(performance.now() - start),
  }
}

if (!synthetic) await localModel(name, AbortSignal.timeout(15000), pin)
console.log(synthetic ? 'Fixture' : name, '· synthetic Python · one repair · first run includes model load')
if (synthetic) {
  const result = await trial('classic-v1', undefined, false)
  console.log(result)
  if (result.result !== 'exact') process.exitCode = 1
} else {
  for (const profile of ['memory-v1', 'plan-v1'])
    console.log(JSON.stringify(await trial(profile, undefined, false, behavior)))
  for (const profile of editProfiles)
    console.log(JSON.stringify(await trial(profile, undefined, false, distant)))
  for (const profile of editProfiles) console.log(JSON.stringify(await trial(profile, undefined, false)))
  for (const inject of [false, true])
    for (const mode of [undefined, 'serial', 'parallel']) {
      if (!inject && !mode) continue
      console.log(JSON.stringify(await trial('precise-v1', mode, inject)))
    }
}
