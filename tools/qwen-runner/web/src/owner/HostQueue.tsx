import { nativeHost } from '../api/native'
import { tr, uiText, locale } from '../i18n'
import { stageLabel } from '../i18n/stage'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TaskClient, Job, Recovery, QueueChange } from '../api/tasks'
import { QueueControls, QueueEditor } from '../components/QueueControls'
import type { TaskUsage } from '../state/answer'
import { describe, RequestError } from '../api/transport'
import type { Threads } from '../state/threads'

const states = {
  queued: 'В очереди',
  running: 'Выполняется',
  paused: 'На паузе',
  failed: 'Не выполнено',
  needs_input: 'Нужно уточнение',
  completed: 'Готово',
  unknown: 'Результат неизвестен',
  cancelled: 'Отменено',
}
const active = ({ state }: Job) => state === 'queued' || state === 'running'
const versions = {
  original: 'исходная версия',
  published: 'записана новая версия',
  different: 'версия отличается',
  unavailable: 'не удалось проверить',
}

// Reading status never restarts work. Poll only while active or while the
// panel is open. An owner can also return to a job from a different tab.
export function useHostQueue(
  api: TaskClient,
  threads: Threads,
  enabled: boolean,
  open: boolean,
  recoveryEnabled = !nativeHost,
) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [canRevise, setCanRevise] = useState(false)
  const [recovery, setRecovery] = useState<Recovery[]>([])
  const [error, setError] = useState('')
  const last = useRef(new Set<string>())
  const listing = useRef(0)
  const refresh = useCallback(
    async (inspect = false) => {
      if (!enabled) return
      const seq = ++listing.current
      try {
        const [list, report] = await Promise.all([
          api.list(),
          inspect && recoveryEnabled ? api.inspect() : undefined,
        ])
        if (seq !== listing.current) return
        if (list.jobs.some((j) => j.turn && last.current.has(j.requestId))) void threads.refresh()
        last.current = new Set(list.jobs.filter(active).map((j) => j.requestId))
        setJobs(list.jobs)
        setCanRevise(list.canRevise === true)
        if (report) setRecovery(report.items)
        setError('')
      } catch (err) {
        if (seq === listing.current) setError(describe(err))
      }
    },
    [api, enabled, threads, recoveryEnabled],
  )
  const pending = jobs.filter(active).length
  useEffect(() => {
    if (!enabled) return
    const check = () => void refresh(true)
    check()
    window.addEventListener('focus', check)
    return () => {
      listing.current++
      window.removeEventListener('focus', check)
    }
  }, [enabled, refresh, open])
  useEffect(() => {
    if (!enabled || (!open && !pending)) return
    const id = setInterval(() => void refresh(), pending ? 1300 : 4500)
    return () => clearInterval(id)
  }, [refresh, enabled, pending, open])
  return {
    api,
    jobs,
    canRevise,
    recovery,
    error,
    refresh,
    pending,
    attention:
      recovery.length +
      jobs.filter((j) => ['paused', 'unknown', 'needs_input', 'failed'].includes(j.state)).length,
  }
}

export function Cost({ value }: { value?: TaskUsage }) {
  if (!value) return null
  return (
    <span className="task-cost">
      {tr('Вызовы') + ' '}
      {value.calls}/{value.maxCalls}
      {' ' + tr('· Вывод') + ' '}
      {value.estimated ? '≈' : ''}
      {value.output}/{value.maxOutput}
      {' ' + tr('ток.')}
    </span>
  )
}

function LiveJob({ api, id }: { api: TaskClient; id: string }) {
  const [stage, setStage] = useState('')
  const [text, setText] = useState('')
  const [cost, setCost] = useState<TaskUsage>()
  useEffect(() => {
    let after = 0,
      stopped = false,
      timer: number
    async function load() {
      try {
        const { job, events, reset } = await api.events(id, after)
        if (stopped) return
        if (reset) {
          setText('')
          setStage('')
          setCost(undefined)
        }
        let suffix = ''
        for (const entry of events) {
          if (entry.stage) setStage(entry.stage)
          if (entry.budget) setCost(entry.budget)
          if (entry.type === 'delta' && entry.text) suffix += entry.text
        }
        if (suffix) setText((prior) => (prior + suffix).slice(-480))
        after = job.seq
      } catch {
        /* The list refresh also reports any loss of connectivity. */
      }
      if (!stopped) timer = window.setTimeout(load, 900)
    }
    void load()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [api, id])
  return (
    <div className="job-preview">
      <progress aria-label={tr('Задача выполняется')} />
      {stage && <small>{stageLabel(stage)}</small>}
      <Cost value={cost} />
      {text && <p>{text}</p>}
    </div>
  )
}

export type QueueView = ReturnType<typeof useHostQueue>
export function HostQueue({
  queue,
  visit,
  working,
}: {
  queue: QueueView
  visit: (job: Job) => void
  working: boolean
}) {
  const { jobs, recovery, api, refresh, error } = queue
  const byId = new Map(jobs.map((job) => [job.requestId, job]))
  const [waiting, set] = useState('')
  const [warning, warn] = useState('')
  const [confirm, review] = useState('')
  const [editor, edit] = useState<{ job: Job; text: string }>()
  const pending = jobs.filter((j) => j.state === 'queued' || j.state === 'paused')
  const stale =
    editor && !pending.some((j) => j.requestId === editor.job.requestId && j.seq === editor.job.seq)
  const staleMessage = tr('Задача уже запущена или очередь изменилась. Правка не применена.')
  async function revise(job: Job, change: QueueChange) {
    set(job.requestId)
    warn('')
    try {
      await api.revise(job, change)
      edit(undefined)
      review('')
    } catch (err) {
      warn(
        err instanceof RequestError && err.status === 409
          ? staleMessage
          : err instanceof RequestError && err.status === 400 && job.mode === 'agent'
            ? tr('Для другого файла или действия добавьте новый вопрос.')
            : describe(err),
      )
    } finally {
      await refresh()
      set('')
    }
  }
  function controls(job: Job) {
    const index = pending.indexOf(job)
    if (!queue.canRevise || index < 0) return null
    function move(other?: Job) {
      if (
        !other ||
        other.state !== job.state ||
        other.dependsOn === job.requestId ||
        job.dependsOn === other.requestId
      )
        return
      return () => void revise(job, { type: 'swap', otherId: other.requestId, otherSeq: other.seq })
    }
    return (
      <QueueControls
        index={index}
        up={move(pending[index - 1])}
        down={move(pending[index + 1])}
        disabled={!!waiting || !!editor}
        edit={() => {
          review('')
          warn('')
          edit({ job, text: job.question })
        }}
        discard={
          pending.some((item) => item.dependsOn === job.requestId)
            ? undefined
            : () => void revise(job, { type: 'discard' })
        }
      />
    )
  }
  async function control(action: Parameters<TaskClient['control']>[0], id: string) {
    set(id)
    warn('')
    try {
      await api.control(action, id)
      review('')
      await refresh(true)
    } catch (error) {
      warn(describe(error))
    } finally {
      set('')
    }
  }
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {warning && !stale && <p role="alert">{warning}</p>}
      {editor && stale && (
        <>
          <p role="alert">{staleMessage}</p>
          <QueueEditor
            value={editor.text}
            disabled
            change={(text) => edit({ ...editor, text })}
            cancel={() => {
              edit(undefined)
              warn('')
            }}
            save={() => {}}
          />
        </>
      )}
      {recovery.map((item) => (
        <section className="job-card" key={item.requestId}>
          <strong>{tr('Сверьте запись с диском')}</strong>
          <p>{tr('Публикация прервалась до сохранения ответа. Проверьте каждый файл перед повтором.')}</p>
          {item.files.map((file) => (
            <div key={file.name}>
              <code>{file.name}</code> · {uiText(versions[file.state])}
            </div>
          ))}
          <button disabled={!!waiting} onClick={() => void control('checked', item.requestId)}>
            {tr('Я проверил файлы')}
          </button>
        </section>
      ))}
      <div className="jobs-heading">
        <strong>
          {tr('На компьютере ·') + ' '}
          {jobs.length}
        </strong>
        <button className="minor" onClick={() => void refresh(true)}>
          {tr('Обновить')}
        </button>
      </div>
      {!jobs.length && (
        <p className="task-hint">{tr('Очередь пуста. Готовые ответы сохранятся в вашей беседе.')}</p>
      )}
      {[
        ...jobs.filter((j) => j.state === 'running'),
        ...pending,
        ...jobs.filter((j) => !active(j) && j.state !== 'paused').reverse(),
      ].map((job) => {
        const stopped = job.state === 'paused'
        const source = job.dependsOn && byId.get(job.dependsOn)
        return (
          <article
            className="job-card"
            id={'job-' + job.requestId}
            tabIndex={-1}
            data-state={job.state}
            key={job.requestId}
          >
            <div className="job-label">
              <b>{uiText(states[job.state])}</b>
              <span>
                {job.mode === 'agent' ? tr('Агент') : tr('Чат')} · {job.model}
              </span>
              <time>
                {new Date(job.createdAt).toLocaleString(locale(), {
                  month: '2-digit',
                  day: '2-digit',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </time>
            </div>
            {editor?.job.requestId === job.requestId && !stale ? (
              <QueueEditor
                value={editor.text}
                disabled={!!waiting}
                change={(text) => edit({ ...editor, text })}
                cancel={() => {
                  edit(undefined)
                  warn('')
                }}
                save={() => void revise(editor.job, { type: 'edit', question: editor.text.trim() })}
              />
            ) : (
              <p>{job.question}</p>
            )}
            {source ? (
              <button
                className="job-source"
                onClick={() => {
                  const card = document.getElementById('job-' + source.requestId)
                  card?.focus({ preventScroll: true })
                  card?.scrollIntoView({ block: 'center' })
                }}
              >
                <span>{tr('Файл из задачи')}</span>
                <bdi>{source.question}</bdi>
              </button>
            ) : (
              job.dependsOn && <small>{tr('Исходная задача удалена')}</small>
            )}
            {job.state === 'running' && <LiveJob id={job.requestId} api={api} />}
            {job.message && <small>{job.message}</small>}
            {confirm === job.requestId && (
              <small>
                {tr('Прочитайте задание и проверьте текущую ветку. Оно будет выполнено с указанной моделью.')}
              </small>
            )}
            <div className="job-actions">
              {controls(job)}
              {job.turn && (
                <button disabled={working} onClick={() => visit(job)}>
                  {tr('Открыть ответ')}
                </button>
              )}
              {stopped &&
                !editor &&
                (confirm === job.requestId ? (
                  <button
                    disabled={!!waiting}
                    className="primary"
                    onClick={() => void control('resume', job.requestId)}
                  >
                    {tr('Подтверждаю запуск')}
                  </button>
                ) : (
                  <button onClick={() => review(job.requestId)}>{tr('Возобновить')}</button>
                ))}
              {active(job) || stopped ? (
                <button
                  disabled={!!waiting || editor?.job.requestId === job.requestId}
                  onClick={() => void control('cancel', job.requestId)}
                >
                  {tr('Отменить')}
                </button>
              ) : (
                <button
                  className="minor"
                  disabled={!!waiting}
                  onClick={() => void control('remove', job.requestId)}
                >
                  {job.state === 'unknown' ? tr('Результат проверен · убрать') : tr('Убрать из журнала')}
                </button>
              )}
            </div>
          </article>
        )
      })}
    </>
  )
}
