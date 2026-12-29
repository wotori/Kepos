import { tr } from '../i18n'
import type { Models } from './useModels'
import { Voice } from './Voice'
import { useFollowStream } from '../components/useFollowStream'
import { Usage, LiveUsage } from '../components/Energy'
import type { PowerMode } from '../state/energy'
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReplyLength } from '../../../client/prompt.mjs'
import type { Model, ownerApi, Target, TemporaryTurn } from '../api/owner'
import { describe, readAnswer, RequestError } from '../api/transport'
import { Modal } from '../components/Modal'
import { Markdown, Streaming, Visuals } from '../markdown/Markdown'
import { Answer } from '../state/answer'
import './temporary.css'

type Props = {
  voice?: ReturnType<typeof ownerApi>['voice']
  guard?: (message: string) => void
  request: ReturnType<typeof ownerApi>['temporary']
  model: string
  models: Model[]
  choose: Models['choose']
  loading: string
  save: (turns: TemporaryTurn[]) => Promise<Target>
  visit: (target: Target, draft: string, model: string) => Promise<boolean>
  allowMultiple: boolean
  power: PowerMode
  replyLength: ReplyLength
  close: () => void
}
export function TemporaryChat({
  voice,
  request,
  guard,
  model: initial,
  models,
  choose,
  loading,
  save,
  visit,
  allowMultiple,
  power,
  replyLength,
  close,
}: Props) {
  const [turns, setTurns] = useState<TemporaryTurn[]>([])
  const [selection, select] = useState(initial)
  const current = models.find((item) => item.id === selection)
  const model = current && !current.load ? current.id : ''
  const [saving, setSaving] = useState(false)
  const [savedTarget, setSavedTarget] = useState<Target>()
  const [pending, show] = useState<{ question: string; live: Answer }>()
  const [draft, change] = useState('')
  const [notice, report] = useState('')
  const task = useRef<AbortController>(null)
  const log = useRef<HTMLDivElement>(null)
  useFollowStream(log, pending?.live)
  useEffect(
    () => () => {
      task.current?.abort()
    },
    [],
  )
  useLayoutEffect(() => {
    if (pending) log.current!.scrollTop = log.current!.scrollHeight
  }, [pending])
  const locked = saving || !!savedTarget
  async function keep() {
    if (!turns.length || pending || saving) return
    setSaving(true)
    report('')
    try {
      // If navigation fails after the commit, retry opening the same copy.
      const target = savedTarget ?? (await save(turns))
      setSavedTarget(target)
      if (!(await visit(target, draft, model))) report(tr('Беседа сохранена. Попробуйте открыть её ещё раз.'))
    } catch (e) {
      report(describe(e))
    } finally {
      setSaving(false)
    }
  }
  async function send(value = draft) {
    const question = value.trim()
    if (locked || !model || !question || task.current) return
    const controller = (task.current = new AbortController())
    const live = new Answer()
    show({ question, live })
    change('')
    report('')
    try {
      const response = await request(
        {
          question,
          model,
          allowMultiple,
          power,
          replyLength,
          turns: turns.slice(-12).map(({ question, answer }) => ({ question, answer })),
        },
        controller.signal,
      )
      const { answer, saved } = await readAnswer(response, (chunk) => live.append(chunk), live.meter)
      setTurns((old) => [...old, { question, answer, model, energy: saved.energy }])
    } catch (e) {
      if (!controller.signal.aborted && guard && e instanceof RequestError && e.status === 412)
        guard(e.message)
      else report(controller.signal.aborted ? tr('Ответ остановлен.') : describe(e))
      change(question)
    } finally {
      live.finish()
      task.current = null
      show(undefined)
    }
  }
  return (
    <Modal
      id="temporaryChat"
      title={tr('Чат без истории')}
      close={() => {
        if (!saving) close()
      }}
    >
      <div className="temporary-controls">
        <select
          aria-label={tr('Модель временного чата')}
          value={current?.id ?? ''}
          disabled={!models.length || !!pending || locked || !!loading}
          onChange={(e) => void choose(e.target.value, { select, notice: report, guard })}
        >
          {!current && (
            <option value="" disabled>
              {models.length ? tr('Выберите модель') : tr('Нет доступных моделей')}
            </option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
              {m.load && ' ' + tr('· загрузить')}
            </option>
          ))}
        </select>
        <button disabled={saving || !!loading || !!pending || !turns.length} onClick={() => void keep()}>
          {saving ? tr('Сохраняю…') : savedTarget ? tr('Открыть беседу') : tr('Сохранить в историю')}
        </button>
      </div>
      <p>
        {savedTarget
          ? tr('Беседа сохранена в истории.')
          : tr('Без сохранения чат исчезнет при закрытии. Модель видит до 12 последних пар сообщений.')}
      </p>
      <Visuals.Provider value={null}>
        <div ref={log} className="temporary-log" tabIndex={0}>
          {(pending ? [...turns, pending] : turns).map((turn, i) => (
            <Fragment key={i}>
              <article className="user">
                <div className="content">{turn.question}</div>
              </article>
              <article className="answer">
                <div className="content">
                  {'live' in turn ? <Streaming answer={turn.live} /> : <Markdown text={turn.answer} />}
                </div>
                {'live' in turn ? <LiveUsage stream={turn.live} /> : <Usage data={turn.energy} />}
              </article>
            </Fragment>
          ))}
        </div>
      </Visuals.Provider>
      <p role="status">{loading ? tr('Загрузка ·') + ' ' + loading + '…' : notice}</p>
      <div className="temporary-input">
        {voice && model && !pending && !draft && !locked && (
          <Voice request={voice} result={(text, submit) => (submit ? void send(text) : change(text))} />
        )}
        <textarea
          aria-label={tr('Временное сообщение')}
          data-focus
          rows={2}
          value={draft}
          placeholder={tr('Сообщение без сохранения')}
          maxLength={8000}
          autoComplete="off"
          spellCheck={false}
          readOnly={!!pending || locked}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send()
            }
          }}
        />
        {pending ? (
          <button onClick={() => task.current?.abort()}>{tr('Стоп')}</button>
        ) : (
          <button
            className="primary"
            disabled={!draft.trim() || !model || locked}
            aria-label={tr('Отправить без сохранения')}
            onClick={() => void send()}
          >
            ↑
          </button>
        )}
      </div>
    </Modal>
  )
}
