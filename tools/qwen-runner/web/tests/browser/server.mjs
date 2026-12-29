import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sqliteRepository } from '../../../kepos/sqlite.mjs'
import { legacyChat } from '../../../kepos/storage.mjs'
import { conversationServer } from '../../../talk.mjs'
import { personalAccess } from '../../../kepos/remote.mjs'
import { inviteGuest } from '../../../guest.mjs'

const models = async () => [
  { id: 'llama', name: 'llama.cpp · Тестовая модель' },
  { id: 'ollama:local', name: 'Ollama · Локальная модель' },
]
const network = { address: '127.0.0.1', netmask: '255.0.0.0' }
const base =
  'Разберём **пример** обмена. Контроллер посылает запрос устройству с адресом `17`. В ответ устройство возвращает значение регистра. Для проверки сравним два случая и разберём условия.\n\n'
const answer = base.repeat(5) + '| Режим | Данные |\n|---|---|\n| A | 12 |\n| B | 25 |'

/** @param {boolean | 'cloudflare'} [personal] */
export async function start(personal = false) {
  const access = personal
    ? personalAccess({
        login: 'owner@example.invalid',
        host: 'home.example.ts.net:8787',
        scheme: 'https',
        origin: 'https://home.example.ts.net:8787',
      })
    : null
  if (personal === 'cloudflare') {
    access.provider = 'cloudflare'
    access.accepts = (req) => req.headers.cookie === 'CF_Authorization=fixture'
  }
  const dir = mkdtempSync(join(tmpdir(), 'kepos-ui-'))
  const calls = [],
    releases = []
  const rows = [],
    ideas = []
  const memory = {
    snapshot: async () => ({
      rows,
      processes: true,
      llama: rows.length ? 'online' : 'offline',
      ollama: 'online',
      total: 16 * 2 ** 30,
    }),
    release: async ({ id }) => {
      releases.push(id)
      rows.length = 0
    },
  }
  let stream, pauseAt, reflectionGate
  async function generate(model, messages, signal, emit, limit, metrics, schema) {
    if (limit === 1536 && messages[0].content.startsWith('Сгруппируй')) {
      if (messages[1].content.startsWith('{')) {
        const { topics, questions } = JSON.parse(messages[1].content)
        emit(JSON.stringify([{ title: topics[0].title, questions: questions.map((q) => q.number) }]))
        return
      }
      const output = JSON.stringify([
        {
          title: 'Сад Эпикура',
          questions: [2, 5, 7],
          category: 'Философия',
          type: 'Обсуждение',
          tags: ['Эпикур'],
        },
        {
          title: 'Обмен по Modbus',
          questions: [1, 3, 6],
          category: 'Электроника',
          type: 'Практика',
          tags: ['Modbus', 'RS-485'],
        },
        { title: 'Линейная алгебра', questions: [4, 8, 9] },
      ])
      const split = output.indexOf('},') + 1
      emit(output.slice(0, split))
      if (reflectionGate) await reflectionGate
      emit(output.slice(split))
      return
    }
    if (!schema && limit === 384) {
      ideas.push(messages)
      if (ideas.length === pauseAt) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        return
      }
      const quote = messages.at(-1).content.includes('**Интерфейс**') ? '**Интерфейс** RS-485' : 'Разберём'
      emit(JSON.stringify([{ text: 'Сигнал RS-485', quote }]))
      return
    }
    if (!schema && limit === 32) {
      emit('Обмен данными')
      return
    }
    const request = messages.at(-1).content
    calls.push({ model, messages, request, limit })
    if (schema?.properties.tool) {
      emit(
        JSON.stringify({
          tool: schema.properties.tool.enum.find((name) => name !== 'chat'),
          plan: schema.properties.plan ? 'Соберу поле из ячеек и добавлю смену поколений.' : undefined,
        }),
      )
      return
    }
    if (schema?.properties.names) {
      emit(JSON.stringify({names:['main.py','helper.py']}))
      return
    }
    if (schema?.properties.action?.enum?.includes('replace_exact')) {
      const { window } = JSON.parse(request)
      if (window.text !== 'print(1)\n') throw Error('Unexpected editor snapshot')
      emit(JSON.stringify({ action: 'replace_exact', old: 'print(1)', new: 'print(2)', start: 0, end: 0 }))
      return
    }
    if (schema?.properties.source) {
      const { source, request: task } = JSON.parse(request)
      if (task.includes('повтор JSON')) {
        emit(JSON.stringify({ source: '{"private":' }))
        return
      }
      if (task.includes('таймер по частям')) {
        const { checkpoint } = JSON.parse(request)
        metrics.context({
          capacity: 8192,
          input: 1024,
          output: checkpoint ? 1024 : 2048,
          limit: 2048,
          estimated: !checkpoint,
          omitted: 0,
        })
        if (!checkpoint) {
          emit('{"source":"seconds = 60\\npri')
          return { finishReason: 'length' }
        } else emit(JSON.stringify({ source: 'print(seconds)\n' }))
        return
      }
      // Fail before the platform-dependent launch check on every attempt.
      const draft = task.includes('сломанный скрипт') ? '' : source ? 'print(2)\n' : 'print(1)\n'
      emit(JSON.stringify({ source: draft }))
      return
    }
    if (messages[0].content.startsWith('Ты помогаешь редактировать один локальный файл')) {
      const { source, file } = JSON.parse(request)
      if (file.endsWith('.py')) {
        emit('```python\n' + (source === null ? 'print(1)' : 'print(2)') + '\n```')
        return
      }
      emit('Готово.\n```js\n' + (source === null ? 'const a = 1' : 'const a = 3') + '\n```')
      return
    }
    if (request === 'Проверка энергии' && metrics) {
      const point = {
        mode: metrics.power.mode,
        seconds: 2,
        samples: 3,
        wh: 0.01,
        watts: 18,
        source: 'system',
        cpuPct: 20,
        tempC: 55,
      }
      metrics.report(point)
      emit('Ответ для проверки.')
      return new Promise((resolve) => {
        stream = { emit, finish: () => resolve({ energy: { ...point, tokens: 12 } }) }
        signal.addEventListener('abort', stream.finish, { once: true })
      })
    }
    if (request === 'Поток' || request.endsWith('\n\nПоток')) {
      return new Promise((resolve) => {
        stream = {
          emit,
          think(text) {
            metrics?.thinking?.(text)
            metrics?.report({ mode: metrics.power.mode, seconds: 1, samples: 0 })
          },
          finish: () => resolve(undefined),
        }
        signal.addEventListener('abort', stream.finish, { once: true })
      })
    }
    if (request === 'Ошибка') throw Error('offline')
    emit(
      '**Интерфейс** RS-485 и RS-232. Напряжение $-12В$.\n\n| Тип | Число |\n|---|---:|\n| Узел | 17 |\n\n',
    )
    emit('```plot\nx^2\n```\n\n```mermaid\ngraph LR\nA-->B\n```')
  }
  const app = conversationServer(
    dir,
    generate,
    '',
    memory,
    (args) => inviteGuest({ ...args, models, network, qr: async () => '' }),
    models,
    access,
    dir, // isolate ~/ destinations inside the test fixture
    true,
    !personal && process.env.KEPOS_TEST_RUST === '1',
  )
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const db = sqliteRepository(dir)
  function save(chat) {
    db.transaction(true, () => db.save(chat))
  }
  const local = 'http://127.0.0.1:' + app.server.address().port
  if (access) access.origin = local
  return {
    save,
    read: (id) => db.transaction(false, () => db.load(id)),
    count: () => db.list().length,
    projects: (rows) => db.transaction(true, () => db.projects.write(rows)),
    legacy(id, source) {
      const path = join(dir, id + '.json')
      writeFileSync(path, source)
      save(legacyChat(dir, id + '.json').chat)
      return path
    },
    pairing: access?.code,
    dir,
    calls,
    ideas,
    releases,
    url: personal ? local : app.url(),
    think(text) {
      stream.think(text)
    },
    chunk(text) {
      stream.emit(text)
    },
    end() {
      stream.finish()
    },
    pauseReflection() {
      const { promise, resolve } = Promise.withResolvers()
      reflectionGate = promise
      return () => {
        reflectionGate = undefined
        resolve()
      }
    },
    pauseIdea(n) {
      pauseAt = n
    },
    resident() {
      rows.push({
        id: 'llama',
        key: 'test',
        name: 'Модель в памяти',
        engine: 'llama.cpp',
        basis: 'RSS',
        bytes: 2 ** 30,
      })
    },
    seed(count, title = 'Длинная ветка') {
      const id = randomUUID()
      const turns = Array.from({ length: count }, (_, i) => ({
        id: 't' + i,
        branch: 'root',
        question: 'Как проверить показание датчика ' + i + '?',
        answer,
        model: 'llama',
      }))
      const notes = [
        { id: 'first', parent: '', at: 't0', side: 'answer', start: 0, quote: 'Разберём', text: 'К началу' },
      ]
      save({ id, createdAt: Date.now(), turns, title, notes, branches: [] })
      return id
    },
    stop() {
      stream?.finish()
      db.close()
      app.stop()
      app.server.close()
      app.server.closeAllConnections()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
