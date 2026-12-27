import { useEffect, useRef, useState } from 'react'
import type { GraphData, Idea, OwnerApi } from '../api/owner'
import { describe, RequestError } from '../api/transport'
import type { Step } from '../state/graph'

type Props = {
  api: OwnerApi
  id: string
  graph: GraphData
  selected: Step
  model: string
  allowMultiple: boolean
  auto?: boolean
  setAuto: (value: boolean) => void
  occupied: boolean
  setExtracting: (value: boolean) => void
  save: (turn: string, ideas: Idea[]) => void
}

export function ExtractIdeas({
  api,
  id,
  graph,
  selected,
  model,
  allowMultiple,
  auto,
  setAuto,
  occupied,
  setExtracting,
  save,
}: Props) {
  const [open, show] = useState(false)
  const [scope, choose] = useState('branch')
  const [message, report] = useState('')
  const [progress, update] = useState('')
  const task = useRef<AbortController | undefined>(undefined)
  useEffect(
    () => () => {
      task.current?.abort()
      task.current = undefined
    },
    [],
  )
  const pending = graph.turns.filter(
    (t) =>
      !t.analyzed &&
      (scope === 'all' || (scope === 'one' ? t.id === selected.id : t.branch === selected.branch)),
  )
  async function run() {
    if (!model || !pending.length || task.current || occupied) return
    const controller = new AbortController()
    task.current = controller
    setExtracting(true)
    let complete = 0
    let count = 0
    report('')
    try {
      for (const turn of pending) {
        controller.signal.throwIfAborted()
        update(complete + 1 + ' / ' + pending.length)
        const { ideas } = await api.ideas({ id, turn: turn.id, model, allowMultiple }, controller.signal)
        controller.signal.throwIfAborted()
        save(turn.id, ideas)
        complete++
        count += ideas.length
      }
      report(count ? 'Добавлено тезисов · ' + count : 'Новых тезисов нет.')
    } catch (error) {
      if (!task.current) return
      const message = controller.signal.aborted
        ? 'Остановлено.'
        : error instanceof RequestError && error.status === 409
          ? 'Модель занята. Повторите после завершения ответа или гостевого сеанса.'
          : describe(error)
      report(message + (complete ? ' Обработано · ' + complete : ''))
    } finally {
      if (task.current === controller) {
        task.current = undefined
        setExtracting(false)
        update('')
      }
    }
  }
  return (
    <div className="idea-controls">
      <button className="idea-toggle" aria-expanded={open} onClick={() => show(!open)}>
        <span>Извлечь тезисы</span>
        <span>{progress || (occupied ? 'Занято' : open ? '−' : '＋')}</span>
      </button>
      {open && (
        <div className="idea-settings">
          <div className="idea-run">
            <select
              aria-label="Из каких ответов извлечь тезисы"
              value={scope}
              disabled={!!progress}
              onChange={(e) => {
                choose(e.target.value)
                report('')
              }}
            >
              <option value="one">Этот ответ</option>
              <option value="branch">Ветка · {selected.title}</option>
              <option value="all">Вся беседа</option>
            </select>
            {progress ? (
              <button onClick={() => task.current?.abort()}>Стоп</button>
            ) : (
              <button
                className="primary"
                disabled={!model || occupied || !pending.length}
                onClick={() => void run()}
              >
                Начать · {pending.length}
              </button>
            )}
          </div>
          <p role="status">
            {progress
              ? 'Ответ ' + progress + '. Закрытие карты остановит разбор.'
              : message ||
                (!model
                  ? 'Выберите модель в чате.'
                  : pending.length
                    ? 'Модель ' +
                      model +
                      ' получит до 8 000 знаков из каждого ещё не обработанного ответа. Заметки останутся у вас.'
                    : 'В этом разделе нет необработанных ответов.')}
          </p>
          {auto !== undefined && (
            <label>
              <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />{' '}
              Автоматически для новых ответов в этой вкладке, когда модель свободна
            </label>
          )}
        </div>
      )}
    </div>
  )
}
