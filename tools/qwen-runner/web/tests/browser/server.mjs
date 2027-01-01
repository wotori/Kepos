import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { browser, records } from '../../../../kepos-core/tests/fixtures/browser.mjs'

const base =
  'Разберём **пример** обмена. Контроллер посылает запрос устройству с адресом `17`. В ответ устройство возвращает значение регистра. Для проверки сравним два случая и разберём условия.\n\n'
const answer = base.repeat(5) + '| Режим | Данные |\n|---|---|\n| A | 12 |\n| B | 25 |'

/** @param {boolean | 'cloudflare'} [personal] */
export async function start(personal = false, sensors = false) {
  const dir = realpathSync(mkdtempSync('/tmp/kp-'))
  let broken = true
  const calls = [],
    ideas = []
  let stream, pauseAt, reflectionGate, dialogueGate
  async function generate(model, messages, signal, emit, limit, metrics, schema) {
    if (limit === 1536 && schema?.items?.properties?.questions) {
      if (JSON.parse(messages[1].content).topics.length) {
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
    if (limit === 384 && schema?.items?.properties?.quote) {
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
    if (schema?.properties?.reply || (request.includes('"разговор":') && limit === 1024)) {
      if (!schema) metrics.thinking('Тестовый фрагмент модели')
      if (dialogueGate) {
        const gate = dialogueGate
        dialogueGate = undefined
        signal.addEventListener(
          'abort',
          () => {
            gate.aborted = true
            gate.release()
          },
          { once: true },
        )
        await gate.promise
        if (signal.aborted) return
      }
      const { слушатель, разговор, участники } = JSON.parse(request)
      const reply = слушатель
        ? 'Попробуем проверить эту догадку на горах.'
        : участники?.length > 2
          ? 'Обсудим вариант номер ' + calls.length + '?'
          : разговор.length
            ? 'Какие следы останутся после дождя?'
            : 'Можно ли услышать, как растёт лес?'
      emit(JSON.stringify({ reply }))
      return
    }
    if (schema?.properties?.field) {
      const visited = JSON.parse(request)['пропусти уже показанные области']
      const field = ['Палинология', 'Дендрохронология', 'Сфрагистика', 'Дипломатика', 'Альгология'].find(
        (t) => !visited.includes(t),
      )
      emit(
        JSON.stringify({
          field,
          title: 'Наблюдение ' + calls.length,
          body: 'Учёные сопоставляют следы прошлого. Пример ' + calls.length + '.',
          next: field === 'Дендрохронология' ? 'Как изучают годичные кольца?' : 'Что изучает ' + field + '?',
        }),
      )
      return
    }
    if (limit === 512 && schema?.properties?.body && schema?.properties?.title) {
      emit(
        JSON.stringify({
          title: 'Годичные кольца ' + calls.length,
          body: 'Рисунок колец дерева зависит от условий его роста. Пример ' + calls.length + '.',
          next: 'Что такое заболонь?',
        }),
      )
      return
    }
    if (schema?.properties.key && schema.properties.value) {
      emit(JSON.stringify({ key: 'Язык примеров', value: 'Rust' }))
      return
    }
    if (schema?.properties.tool) {
      if (request === 'Попробуй ещё раз') broken = false
      emit(
        JSON.stringify({
          tool: schema.properties.tool.enum.find((name) => name !== 'chat'),
          plan: schema.properties.plan ? 'Соберу поле из ячеек и добавлю смену поколений.' : undefined,
        }),
      )
      return
    }
    if (schema?.properties.names) {
      emit(JSON.stringify({ names: ['main.py', 'helper.py'] }))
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
        if (!checkpoint) {
          emit('{"source":"seconds = 60\\npri')
          return { finishReason: 'length' }
        } else emit(JSON.stringify({ source: 'print(seconds)\n' }))
        return
      }
      // Fail before the platform-dependent launch check on every attempt.
      const fail = task.includes('сломанный скрипт') && broken

      const draft = fail ? '' : source ? 'print(2)\n' : 'print(1)\n'
      emit(JSON.stringify({ source: draft }))
      return
    }
    if (messages[0].content.startsWith('Помоги с одним файлом Kepos')) {
      const { source, file } = JSON.parse(request)
      if (file.endsWith('.py')) {
        emit('```python\n' + (source === null ? 'print(1)' : 'print(2)') + '\n```')
        return
      }
      emit('Готово.\n```js\n' + (source === null ? 'const a = 1' : 'const a = 3') + '\n```')
      return
    }
    if (request === 'Проверка энергии' && metrics) {
      emit('Ответ для проверки.')
      return new Promise((resolve) => {
        stream = { emit, finish: () => resolve(undefined) }
        signal.addEventListener('abort', stream.finish, { once: true })
      })
    }
    if (request === 'Поток' || request.endsWith('\n\nПоток')) {
      return new Promise((resolve) => {
        stream = {
          emit,
          think(text) {
            metrics?.thinking?.(text)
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
  const app = await browser(dir, generate, personal, sensors)
  const db = records(dir)
  const { save } = db
  return {
    ...app,
    ...db,
    legacy(id, source) {
      const path = join(dir, 'Library/Application Support/QwenRunner/conversations', id + '.json')
      writeFileSync(path, source)
      const chat = JSON.parse(source)
      const turns = chat.turns.map((t, i) => ({ ...t, id: 't' + i, branch: 'root' }))
      save({ id, turns, createdAt: Date.now(), notes: [], branches: [] })
      return path
    },
    dir,
    calls,
    ideas,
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
    pauseDialogue() {
      const { promise, resolve } = Promise.withResolvers()
      dialogueGate = { promise, aborted: false, release: () => resolve() }
      return dialogueGate
    },
    pauseIdea(n) {
      pauseAt = n
    },
    seed(count, title = 'Длинная ветка') {
      const id = randomUUID()
      const turns = Array.from({ length: count }, (_, i) => ({
        id: 't' + i,
        branch: 'root',
        question: 'Как проверить показание датчика ' + i + '?',
        answer,
        model: 'ollama:fixture',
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
      return app.stop().finally(() => rmSync(dir, { recursive: true, force: true }))
    },
  }
}
