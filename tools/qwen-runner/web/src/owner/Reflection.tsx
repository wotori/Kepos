import { tr, uiText } from '../i18n'
import { AnalysisProgress } from './AnalysisProgress'
import { useEffect, useRef, useState } from 'react'
import type { OwnerApi, ReflectionProgress, Topic } from '../api/owner'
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
  save: (topics: Topic[]) => void | Promise<void>
}

const phases = {
  waiting: 'Ожидаю модель',
  grouping: 'Группирую вопросы',
  checking: 'Проверяю темы',
  refreshing: 'Обновляю историю',
}

type Progress = ReflectionProgress | { phase: 'refreshing'; total?: undefined }

export function ReflectionMeter({
  progress,
  remaining,
  stop,
}: {
  progress?: Progress
  remaining: number
  stop: () => void
}) {
  const phase = progress?.phase ?? 'waiting'
  const total = progress?.total ?? remaining
  const count = progress?.phase === 'grouping' && progress.assigned ? progress.assigned : undefined
  const label = count
    ? tr('Распределено') + ' ' + count + ' ' + tr('из') + ' ' + total
    : uiText(phases[phase])
  return (
    <>
      <AnalysisProgress
        name={tr('Рефлексия')}
        label={label}
        completed={count}
        total={total}
        description={count ? label : label + tr('. Вопросов:') + ' ' + total}
      />
      <button disabled={phase === 'refreshing'} onClick={stop}>
        {tr('Стоп')}
      </button>
    </>
  )
}

export function useReflectionTask({
  api,
  id,
  model,
  allowMultiple,
  busy,
  setRunning,
  save,
}: Pick<Props, 'api' | 'id' | 'model' | 'allowMultiple' | 'busy' | 'setRunning' | 'save'>) {
  const [error, report] = useState('')
  const [progress, update] = useState<Progress>()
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
    update(undefined)
    setRunning(true)
    report('')
    try {
      const result = await api.reflect({ id, model, allowMultiple }, controller.signal, (event) => {
        if (task.current === controller && !controller.signal.aborted) update(event)
      })
      if (controller.signal.aborted) return
      update({ phase: 'refreshing' })
      await save(result.topics)
    } catch (e) {
      if (task.current && !controller.signal.aborted) report(describe(e))
    } finally {
      if (task.current === controller) {
        task.current = null
        setRunning(false)
      }
    }
  }

  return { error, progress, report, run, stop: () => task.current?.abort() }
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
  const complete = !!topics && !remaining
  const [setup, configure] = useState(false)
  const { error, progress, report, run, stop } = useReflectionTask({
    api,
    id,
    model,
    allowMultiple,
    busy: busy || complete,
    setRunning,
    save: async (topics) => {
      await save(topics)
      configure(false)
    },
  })
  return (
    <div className="reflection">
      {topics && (
        <div className="map-mode" role="group" aria-label={tr('Структура беседы')}>
          <button aria-pressed={lane === undefined} onClick={() => show(false)}>
            {tr('Оригинал')}
          </button>
          <button aria-pressed={lane !== undefined} onClick={() => show(true)}>
            {tr('После рефлексии')}
          </button>
        </div>
      )}
      {topics && lane !== undefined && (
        <select
          aria-label={tr('Перейти к теме')}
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
          disabled={complete}
          aria-expanded={complete ? undefined : setup}
          onClick={() => {
            configure(!setup)
            report('')
          }}
        >
          {complete
            ? tr('Всё разобрано')
            : setup
              ? tr('Отмена')
              : topics
                ? tr('Дополнить · +') + remaining
                : tr('Рефлексия')}
        </button>
      )}
      {!topics && !setup && <span>{tr('Сгруппировать вопросы и добавить категории и теги в историю')}</span>}
      {setup && !complete && (
        <div className="reflect-setup">
          {running ? (
            <ReflectionMeter {...{ progress, remaining, stop }} />
          ) : (
            <>
              <span role="status">
                {error ||
                  (busy
                    ? tr('Дождитесь, пока модель освободится.')
                    : !model
                      ? tr('Выберите модель в чате.')
                      : topics
                        ? model +
                          ' ' +
                          tr(
                            'получит только новые вопросы и названия прежних тем. Сохранённые темы и метки останутся на месте.',
                          )
                        : model +
                          ' ' +
                          tr(
                            'получит только текст вопросов из всех веток. Длинные вопросы будут сокращены.',
                          ) +
                          ' ' +
                          tr(
                            'Категории, типы задач и теги появятся в истории и саду. Исходное дерево сохранится.',
                          ))}
              </span>
              <button className="primary" disabled={!model || busy} onClick={() => void run()}>
                {topics ? tr('Разобрать новые') : tr('Разобрать по темам')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
