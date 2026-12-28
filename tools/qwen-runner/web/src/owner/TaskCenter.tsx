import { useEffect, useRef, useState } from 'react'
import { Modal } from '../components/Modal'
import { describe } from '../api/transport'
import type { Target, Execution } from '../api/owner'
import type { Review } from '../api/tasks'
import type { TaskUsage } from '../state/answer'
import type { Threads } from '../state/threads'
import { Cost, HostQueue, type QueueView } from './HostQueue'
import './task-center.css'

type Props = {
  threads: Threads
  queue: QueueView
  model: string
  allowMultiple: boolean
  group?: string
  visit: (link: Target & { turn?: string; execution?: Execution }) => void
  close: () => void
}
type Plan = { token: string; preview?: Review; usage: TaskUsage }
type Step = 'submit' | 'plan' | 'prepare' | 'publish'
const steps = {
  submit: 'Передаю задачу серверу',
  plan: 'Составляю список файлов',
  prepare: 'Готовлю изменения',
  publish: 'Сохраняю файлы',
}

function FilePreview({ preview }: { preview: Review }) {
  return (
    <section className="file-preview">
      <h3>Проверьте изменения · {preview.files.length}</h3>
      {preview.files.map(({ name, before, after }) => (
        <details key={name}>
          <summary>
            <code>{name}</code> ·{' '}
            {before === null ? 'Новый файл' : before === after ? 'Без изменений' : 'Правка'}
          </summary>
          <div className="compare-files">
            {before !== null && (
              <div>
                <small>Сейчас</small>
                <pre>{before}</pre>
              </div>
            )}
            <div>
              <small>После записи</small>
              <pre>{after}</pre>
            </div>
          </div>
        </details>
      ))}
      <ul>
        {preview.checks.map((text, i) => (
          <li key={i}>{text}</li>
        ))}
      </ul>
      <p className="task-hint">При записи версии сверяются повторно. Предпросмотр действует 10 минут.</p>
    </section>
  )
}

export function TaskCenter({ threads, queue, model, allowMultiple, group, close, visit }: Props) {
  const { api } = queue
  const { chat, draft, mode, file, activity, uncertain, revision } = threads.snapshot()
  const [files, choose] = useState(false)
  const [names, list] = useState('')
  const [plan, hold] = useState<Plan>()
  const [error, warn] = useState('')
  const [busy, working] = useState<Step>()
  const [stage, report] = useState('')
  const [usage, meter] = useState<TaskUsage>()
  const [saved, done] = useState<Target & { turn: string }>()
  const controller = useRef<AbortController | null>(null)
  const token = useRef<string | undefined>(undefined)
  const [accepted, setAccepted] = useState(false)
  const workingHere = activity.length > 0
  const locked = !!busy || !!plan
  const manual = file && !file.managed
  const ready = !!draft.trim() && !!model && !manual && !(uncertain && mode === 'agent') && !workingHere
  const selected = names
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
  const label =
    chat.branch === 'root'
      ? chat.title || 'Новая беседа'
      : chat.branches.find((b) => b.id === chat.branch)?.title || 'Ветка'
  useEffect(
    () => () => {
      controller.current?.abort()
      if (token.current) void api.discard(token.current).catch(() => {})
    },
    [api],
  )
  useEffect(() => {
    if (!plan || busy !== 'prepare') return
    let active = true
    const id = setInterval(
      () =>
        void api
          .progress(plan.token)
          .then((info) => {
            if (!active) return
            if (info.stage) report(info.stage)
            if (info.usage) meter(info.usage)
          })
          .catch(() => {}),
      750,
    )
    return () => {
      active = false
      clearInterval(id)
    }
  }, [api, busy, plan])
  function reset() {
    controller.current?.abort()
    if (token.current) void api.discard(token.current).catch(() => {})
    token.current = undefined
    hold(undefined)
    meter(undefined)
    report('')
  }
  async function run(step: Step) {
    if (busy || !ready) return
    const control = new AbortController()
    controller.current = control
    working(step)
    warn('')
    report('')
    const exactDraft = draft
    try {
      if (step === 'submit') {
        const job = threads.taskRequest(model, allowMultiple)
        await api.submit(job, chat.id ? undefined : group)
        setAccepted(true)
      } else if (step === 'plan') {
        const job = threads.taskRequest(model, allowMultiple, true)
        const res = await api.plan(job, selected.length ? selected : undefined, control.signal)
        token.current = res.token
        list(res.names.join('\n'))
        hold(res)
        meter(res.usage)
        return
      } else if (step === 'prepare' && plan) {
        const res = await api.prepare(plan.token, selected, control.signal)
        token.current = res.token
        hold(res)
        meter(res.usage)
        return
      } else if (step === 'publish' && plan?.preview) {
        const res = await api.publish(plan.token)
        token.current = undefined
        hold(undefined)
        done(res)
        void threads.refresh()
      } else return
      const now = threads.snapshot()
      if (now.revision === revision && now.draft === exactDraft) threads.type('')
      await queue.refresh(true)
    } catch (error) {
      if (step === 'prepare' || step === 'publish') reset()
      if (!control.signal.aborted)
        warn(describe(error) + (step === 'publish' ? ' Проверьте историю и журнал перед повтором.' : ''))
      void queue.refresh(true)
    } finally {
      controller.current = null
      working(undefined)
      report('')
    }
  }
  const saving = busy === 'publish' || busy === 'submit'
  return (
    <Modal
      id="taskCenter"
      title="Задачи"
      close={() => {
        if (!saving) close()
      }}
    >
      <div className="task-tabs" role="group" aria-label="Вид задачи">
        {[false, true].map((tab) => (
          <button
            key={String(tab)}
            aria-pressed={files === tab}
            disabled={locked}
            onClick={() => {
              choose(tab)
              warn('')
              done(undefined)
            }}
          >
            {tab ? 'Несколько файлов' : 'Фоновая очередь'}
          </button>
        ))}
      </div>
      {saved ? (
        <section className="job-card" data-state="completed">
          <strong>Файлы сохранены в папке ветки</strong>
          <div className="job-actions">
            <button className="primary" onClick={() => visit(saved)}>
              Открыть ответ
            </button>
            <button
              onClick={() =>
                void threads.api
                  .call('/files', { action: 'show', id: saved.id, branch: saved.branch })
                  .then((row) => {
                    if (row.path) report(row.path)
                  })
                  .catch((e) => warn(describe(e)))
              }
            >
              Показать папку
            </button>
          </div>
          {stage && <small>{stage}</small>}
        </section>
      ) : (
        <>
          <div className="job-label">
            <b>{mode === 'agent' ? 'Агент' : 'Чат'}</b>
            <span>{model || 'Модель не выбрана'}</span>
            <span>{label}</span>
          </div>
          <textarea
            aria-label="Текст задачи"
            maxLength={8000}
            disabled={locked}
            data-focus
            rows={3}
            value={draft}
            onChange={(event) => {
              setAccepted(false)
              threads.type(event.currentTarget.value)
            }}
            placeholder={
              files ? 'Например, сделай секундомер на HTML, CSS и JS' : 'Что выполнить на этом компьютере?'
            }
          />
          {manual ? (
            <p className="task-hint">Сначала отключите ручную правку файла.</p>
          ) : files && mode !== 'agent' ? (
            <button onClick={() => threads.setMode('agent')}>Включить режим «Агент»</button>
          ) : files ? (
            <div>
              {!plan?.preview && (
                <>
                  <label htmlFor="fileNames">
                    {plan ? 'Проверьте список и разрешите подготовку' : 'Файлы в папке ветки · от 2 до 6'}
                  </label>
                  <textarea
                    id="fileNames"
                    disabled={!!busy}
                    rows={3}
                    maxLength={1024}
                    value={names}
                    onChange={(e) => list(e.currentTarget.value)}
                    placeholder="По одному имени в строке или оставьте поле пустым для предложения модели"
                  />
                  <p className="task-hint">
                    Только имена без путей. Агент получит содержимое выбранных файлов, которыми управляет в
                    этой ветке. Перед записью вы увидите результат.
                  </p>
                </>
              )}
              {plan?.preview && <FilePreview preview={plan.preview} />}
              <Cost value={usage} />
              <div className="job-actions">
                {!plan ? (
                  <button className="primary" disabled={!ready || !!busy} onClick={() => void run('plan')}>
                    {selected.length ? 'Проверить список' : 'Предложить файлы'}
                  </button>
                ) : plan.preview ? (
                  <button className="primary" disabled={!ready || !!busy} onClick={() => void run('publish')}>
                    Подтвердить запись
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={!ready || !!busy || selected.length < 2 || selected.length > 6}
                    onClick={() => void run('prepare')}
                  >
                    Подготовить изменения
                  </button>
                )}
                {(plan || busy) && !saving && <button onClick={() => reset()}>Отменить</button>}
              </div>
            </div>
          ) : (
            <>
              <div className="job-actions">
                <button className="primary" disabled={!ready || !!busy} onClick={() => void run('submit')}>
                  Выполнить в фоне
                </button>
                <button disabled={!!busy} onClick={() => threads.setMode(mode === 'chat' ? 'agent' : 'chat')}>
                  Выбрать {mode === 'chat' ? '«Агент»' : '«Чат»'}
                </button>
              </div>
              <p className="task-hint">
                {accepted
                  ? 'Задание принято. Вкладку можно закрыть. '
                  : 'После приёма можно закрыть вкладку. '}
                Оставьте компьютер включённым и сервер запущенным. Журнал хранится 7 дней.
              </p>
            </>
          )}
          {workingHere && <small>Дождитесь ответов в очереди вкладки.</small>}
          {uncertain && mode === 'agent' && <small>Проверьте результат предыдущего действия в беседе.</small>}
          {busy && (
            <div role="status" className="job-preview">
              <progress aria-label={steps[busy]} />
              {stage || steps[busy]}…
            </div>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {!files && <HostQueue queue={queue} working={workingHere || !!busy} visit={visit} />}
    </Modal>
  )
}
