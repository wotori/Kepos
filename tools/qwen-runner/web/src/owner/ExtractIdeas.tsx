import { AnalysisProgress } from './AnalysisProgress'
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
  const [batch, setBatch] = useState<{ target: string; title: string }>()
  const task = useRef<AbortController | undefined>(undefined)
  useEffect(
    () => () => {
      task.current?.abort()
      task.current = undefined
    },
    [],
  )
  // A click elsewhere on the map must not change the scope of an active run.
  // Count only saved answers, including those with an empty list of ideas.
  const totalDone = graph.turns.filter((t) => t.analyzed).length
  const target =
    batch?.target ?? (scope === 'one' ? selected.id : scope === 'branch' ? selected.branch : 'all')
  const answers = graph.turns.filter(
    (t) => scope === 'all' || (scope === 'one' ? t.id === target : t.branch === target),
  )
  const pending = answers.filter((t) => !t.analyzed)
  const done = answers.length - pending.length
  const saved = answers.reduce((n, t) => n + (t.ideas?.filter((i) => i.kind === 'model').length ?? 0), 0)
  useEffect(() => report(''), [target, scope])
  async function run() {
    if (!model || !pending.length || task.current || occupied) return
    const controller = new AbortController()
    task.current = controller
    setExtracting(true)
    setBatch({ target, title: selected.title })
    report('')
    try {
      for (const turn of pending) {
        controller.signal.throwIfAborted()
        const { ideas } = await api.ideas({ id, turn: turn.id, model, allowMultiple }, controller.signal)
        controller.signal.throwIfAborted()
        save(turn.id, ideas)
      }
    } catch (error) {
      if (!task.current) return
      const message = controller.signal.aborted
        ? 'Остановлено.'
        : error instanceof RequestError && error.status === 409
          ? 'Модель занята. Повторите после завершения ответа или гостевого сеанса.'
          : describe(error)
      report(message)
    } finally {
      if (task.current === controller) {
        task.current = undefined
        setExtracting(false)
        setBatch(undefined)
      }
    }
  }
  return (
    <div className="idea-controls">
      <button className="idea-toggle" aria-expanded={open} onClick={() => show(!open)}>
        <span>
          {batch
            ? 'Извлекаю тезисы'
            : totalDone === graph.turns.length
              ? 'Тезисы · готово ✓'
              : totalDone
                ? 'Тезисы · ' + totalDone + ' из ' + graph.turns.length
                : 'Извлечь тезисы'}
        </span>
        <span>{!batch && occupied ? 'Занято' : open ? '−' : '＋'}</span>
      </button>
      {batch && (
        <AnalysisProgress
          name="Извлечение тезисов"
          label={'Обработано ' + done + ' из ' + answers.length}
          completed={done}
          total={answers.length}
        />
      )}
      {open && (
        <div className="idea-settings">
          <div className="idea-run">
            <select
              aria-label="Из каких ответов извлечь тезисы"
              value={scope}
              disabled={!!batch}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="one">Этот ответ</option>
              <option value="branch">Ветка · {batch?.title ?? selected.title}</option>
              <option value="all">Вся беседа</option>
            </select>
            {batch ? (
              <button onClick={() => task.current?.abort()}>Стоп</button>
            ) : (
              <button
                className="primary"
                disabled={!model || occupied || !pending.length}
                onClick={() => void run()}
              >
                {!answers.length
                  ? 'Нет ответов'
                  : !pending.length
                    ? 'Готово ✓'
                    : (done ? 'Продолжить · ' : 'Начать · ') + pending.length}
              </button>
            )}
          </div>
          <p role={batch ? undefined : 'status'}>
            {batch ? (
              'Закрытие карты остановит разбор. Готовые тезисы сохранятся.'
            ) : !answers.length ? (
              'В этой ветке пока нет ответов.'
            ) : (
              <>
                {done > 0 && (
                  <>
                    Обработано {done} из {answers.length}. Тезисов {saved}.{' '}
                  </>
                )}
                {!pending.length
                  ? 'Повторный разбор не нужен.'
                  : message ||
                    (!model
                      ? 'Выберите модель в чате.'
                      : model +
                        ' получит до 8 000 знаков только из необработанных ответов. Заметки останутся у вас.')}
              </>
            )}
          </p>
          {auto !== undefined && (
            <label>
              <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />{' '}
              Автоматически разбирать новые ответы в этой вкладке, когда модель свободна
            </label>
          )}
        </div>
      )}
    </div>
  )
}
