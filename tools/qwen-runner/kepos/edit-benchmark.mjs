// Manual, local-only evaluation. No chat database, shell or file destination.
// A synthetic file and a fault injected into one valid replacement let us
// distinguish solving an edit from detecting and repairing a bad candidate.
import { localModel, localRequest } from '../local.mjs'
import { bindCore, createCoreHost } from './core-transport.mjs'
import { withEditorPack } from './editor-pack.mjs'
import { harness } from './harness.mjs'
import { taskBudget } from './task-budget.mjs'
import { editProfiles } from './strategy-settings.mjs'

const name = process.env.KEPOS_BENCH_MODEL || 'gemma4:26b'
const running = await localRequest('/api/ps')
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

async function trial(core, editProfile, editReview, inject, scenario = single) {
  const { question, source, expected } = scenario
  const data = { question, model: 'ollama:' + name }
  let remembered = 0,
    assessments = 0
  const start = performance.now()
  let output,
    injected = false,
    fault
  async function generate(_, messages, signal, emit, limit, meter, schema) {
    try {
      const flags = await localModel(name, signal, (id) => {
        pin(id)
        meter.bindModel(id)
      })
      const fit = await meter.reserve(messages, 4096, Math.min(limit, 384), undefined, signal)
      if (schema.properties.goal_1) assessments++
      if (schema.properties.action && JSON.parse(fit.messages.at(-1).content).memory?.recent?.length)
        remembered++
      const response = await localRequest(
        '/api/chat',
        {
          model: name,
          messages: fit.messages,
          stream: false,
          keep_alive: '15s',
          format: schema,
          options: { temperature: 0, num_ctx: 4096, num_predict: fit.limit },
          ...flags,
        },
        90000,
        signal,
      )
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
        usage: { input: response.prompt_eval_count, output: response.eval_count, estimated: false },
      }
    } catch (error) {
      fault ??= error
      throw error
    }
  }
  const budget = taskBudget({ model: data.model, generate, maxCalls: 7 })
  const file = {
    name: 'demo.py',
    source,
    validate() {},
    commit(target, text) {
      output = text
      return { name: 'demo.py', version: 'a'.repeat(64) }
    },
  }
  const task = await bindCore(
    { ...core, editReview },
    harness,
  )({
    rust: true,
    data,
    files: { action: () => file },
    budget,
    emit() {},
    agent: { mode: 'agent', editProfile, strategy: 'repair', maxRepairs: 1, checkSeconds: 1 },
    messages: [{ role: 'user', content: question }],
    check: async () => {
      throw Error('unexpected launch')
    },
  })
  if (fault) throw fault
  const receipt = task.finish({ id: 'target', branch: 'root' })
  const result =
    inject && !injected
      ? 'not exercised'
      : output === expected
        ? 'exact'
        : output === undefined
          ? 'stopped'
          : 'wrong'
  const { calls, input, output: tokens } = budget.snapshot()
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

await localModel(name, AbortSignal.timeout(15000), pin)
console.log(name, '· synthetic Python · 4096 context · one repair · first run includes model load')
const host = createCoreHost()
try {
  const core = await withEditorPack(host, 'tools/kepos-core/packs/code.json')
  for (const profile of ['memory-v1', 'plan-v1'])
    console.log(JSON.stringify(await trial(core, profile, undefined, false, behavior)))
  for (const profile of editProfiles)
    console.log(JSON.stringify(await trial(core, profile, undefined, false, distant)))
  for (const profile of editProfiles)
    console.log(JSON.stringify(await trial(core, profile, undefined, false)))
  for (const inject of [false, true])
    for (const mode of [undefined, 'serial', 'parallel']) {
      if (!inject && !mode) continue
      console.log(JSON.stringify(await trial(core, 'precise-v1', mode, inject)))
    }
} finally {
  host.stop()
}
