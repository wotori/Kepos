import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReplyLength } from '../../../kepos/prompt.mjs'
import type { ownerApi } from '../api/owner'
import { describe, readAnswer } from '../api/transport'
import { Modal } from '../components/Modal'
import { Markdown, Streaming, Visuals } from '../markdown/Markdown'
import { Answer } from '../state/answer'
import './temporary.css'

type Props = {
  request: ReturnType<typeof ownerApi>['temporary']
  model: string
  allowMultiple: boolean
  replyLength: ReplyLength
  close: () => void
}
type Turn = { question: string; answer: string }

export function TemporaryChat({ request, model, allowMultiple, replyLength, close }: Props) {
  const [turns, setTurns] = useState<Turn[]>([])
  const [pending, show] = useState<{ question: string; live: Answer }>()
  const [draft, change] = useState('')
  const [notice, report] = useState('')
  const task = useRef<AbortController>(null)
  const log = useRef<HTMLDivElement>(null)
  useEffect(
    () => () => {
      task.current?.abort()
    },
    [],
  )
  useLayoutEffect(() => {
    if (pending) log.current!.scrollTop = log.current!.scrollHeight
  }, [pending])
  async function send() {
    const question = draft.trim()
    if (!model || !question || task.current) return
    const controller = (task.current = new AbortController())
    const live = new Answer()
    show({ question, live })
    change('')
    report('')
    try {
      const response = await request(
        { question, model, allowMultiple, replyLength, turns: turns.slice(-12) },
        controller.signal,
      )
      const { answer } = await readAnswer(response, (chunk) => live.append(chunk))
      setTurns((old) => [...old, { question, answer }])
    } catch (e) {
      report(controller.signal.aborted ? 'Ответ остановлен.' : describe(e))
      change(question)
    } finally {
      live.finish()
      task.current = null
      show(undefined)
    }
  }
  return (
    <Modal id="temporaryChat" title="Чат без истории" close={close}>
      <p>
        {model || 'Сначала выберите модель в чате.'} · Kepos не сохраняет этот диалог. Закрытие окна очистит
        переписку. В контексте до 12 последних ответов.
      </p>
      <Visuals.Provider value={null}>
        <div ref={log} className="temporary-log" tabIndex={0}>
          {turns.map(({ question, answer }, i) => (
            <Fragment key={i}>
              <article className="user">
                <div className="content">{question}</div>
              </article>
              <article className="answer">
                <div className="content">
                  <Markdown text={answer} />
                </div>
              </article>
            </Fragment>
          ))}
          {pending && (
            <>
              <article className="user">
                <div className="content">{pending.question}</div>
              </article>
              <article className="answer">
                <div className="content">
                  <Streaming answer={pending.live} />
                </div>
              </article>
            </>
          )}
        </div>
      </Visuals.Provider>
      <p role="status">{notice}</p>
      <div className="temporary-input">
        <textarea
          aria-label="Временное сообщение"
          data-focus
          rows={2}
          value={draft}
          placeholder="Сообщение без сохранения"
          maxLength={8000}
          autoComplete="off"
          spellCheck={false}
          readOnly={!!pending}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send()
            }
          }}
        />
        {pending ? (
          <button onClick={() => task.current?.abort()}>Стоп</button>
        ) : (
          <button
            className="primary"
            disabled={!draft.trim() || !model}
            aria-label="Отправить без сохранения"
            onClick={() => void send()}
          >
            ↑
          </button>
        )}
      </div>
    </Modal>
  )
}
