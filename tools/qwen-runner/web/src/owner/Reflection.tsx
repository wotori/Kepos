import { useEffect, useRef, useState } from 'react'
import type { OwnerApi, Topic } from '../api/owner'
import { describe } from '../api/transport'

type Props = {
  api: OwnerApi
  id: string
  model: string
  allowMultiple: boolean
  busy: boolean
  running: boolean
  setRunning: (value: boolean) => void
  topics?: Topic[]
  remaining: number
  lane?: number
  show: (value: boolean) => void
  jump: (id: string) => void
  save: (topics: Topic[]) => void
}

export function Reflection({
  api,
  id,
  model,
  allowMultiple,
  busy,
  running,
  setRunning,
  topics,
  remaining,
  lane,
  show,
  jump,
  save,
}: Props) {
  const [setup, configure] = useState(false)
  const [error, report] = useState('')
  const task = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      task.current?.abort()
      task.current = null
    },
    [],
  )
  async function run() {
    if (task.current || !model || busy) return
    const controller = new AbortController()
    task.current = controller
    setRunning(true)
    report('')
    try {
      const result = await api.reflect({ id, model, allowMultiple }, controller.signal)
      if (controller.signal.aborted) return
      save(result.topics)
      configure(false)
    } catch (e) {
      if (task.current && !controller.signal.aborted) report(describe(e))
    } finally {
      if (task.current === controller) {
        task.current = null
        setRunning(false)
      }
    }
  }

  return (
    <div className="reflection">
      {topics && (
        <div className="map-mode" role="group" aria-label="Структура беседы">
          <button aria-pressed={lane === undefined} onClick={() => show(false)}>
            Оригинал
          </button>
          <button aria-pressed={lane !== undefined} onClick={() => show(true)}>
            После рефлексии
          </button>
        </div>
      )}
      {topics && lane !== undefined && (
        <select
          aria-label="Перейти к теме"
          value={lane}
          onChange={(e) => jump(topics[Number(e.target.value)].turns[0])}
        >
          {topics.map(({ title, turns }, i) => (
            <option key={i} value={i}>
              {title} · {turns.length}
            </option>
          ))}
        </select>
      )}
      {!running && (
        <button
          className="reflect-button"
          aria-expanded={setup}
          onClick={() => {
            configure(!setup)
            report('')
          }}
        >
          {setup ? 'Отмена' : topics ? 'Обновить темы' : 'Рефлексия'}
          {!setup && !!remaining && ' · +' + remaining}
        </button>
      )}
      {!topics && !setup && <span>Сгруппировать вопросы и добавить категории и теги в историю</span>}
      {setup && (
        <div className="reflect-setup">
          <span role="status">
            {error ||
              (running
                ? 'Распределяю вопросы по темам…'
                : busy
                  ? 'Дождитесь, пока модель освободится.'
                  : !model
                    ? 'Выберите модель в чате.'
                    : model +
                      ' получит только текст вопросов из всех веток. Длинные вопросы будут сокращены. ' +
                      (topics ? 'Новая группировка заменит предыдущую. ' : '') +
                      'Категории, типы задач и теги появятся в истории и саду. Исходное дерево сохранится.')}
          </span>
          {running ? (
            <button onClick={() => task.current?.abort()}>Стоп</button>
          ) : (
            <button className="primary" disabled={!model || busy} onClick={() => void run()}>
              Разобрать по темам
            </button>
          )}
        </div>
      )}
    </div>
  )
}
