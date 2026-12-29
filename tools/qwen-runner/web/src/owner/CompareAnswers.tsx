import { tr } from '../i18n'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Conversation, OwnerApi, Turn } from '../api/owner'
import { describe } from '../api/transport'
import { Modal } from '../components/Modal'
import { Markdown, Visuals } from '../markdown/Markdown'
import './compare.css'

type Fork = Conversation['branches'][number]

// A comparison always uses the direct successors of the fork point.
// Identical questions later in the conversation have different histories.
function successor(view: Conversation, fork: Fork) {
  const pos = view.turns.findIndex((t) => t.id === fork.at)
  const turn = pos < 0 ? undefined : view.turns[pos + 1]
  return turn?.branch === view.branch ? turn : undefined
}

function Answer({ label, turn }: { label: string; turn: Turn }) {
  const mode = turn.replyThinking === undefined ? '' : turn.replyThinking ? tr('Обдумать') : tr('Сразу')
  const seconds = turn.energy?.seconds
  return (
    <section>
      <h3>{label}</h3>
      <small>
        {[turn.model, mode, seconds && seconds.toFixed(1) + ' ' + tr('с')].filter(Boolean).join(' · ')}
      </small>
      <div className="content">
        <Markdown text={turn.answer} />
      </div>
    </section>
  )
}

export function Compare({ api, chat, fork }: { api: OwnerApi; chat: Conversation; fork: Fork }) {
  const [visible, show] = useState(false)
  const [other, setOther] = useState<Conversation>()
  const [error, fail] = useState('')
  const parent = fork.parent === chat.branch
  const branch = parent ? fork.id : fork.parent
  const current = successor(chat, fork)
  const second = other && successor(other, fork)
  useEffect(() => {
    if (!visible) return
    let cancelled = false
    void api.call('/read', { id: chat.id, branch }).then(
      (view) => {
        if (!cancelled) setOther(view)
      },
      (err) => {
        if (!cancelled) fail(describe(err))
      },
    )
    return () => {
      cancelled = true
    }
  }, [visible, api, branch, chat.id])
  if (!current) return null
  return (
    <>
      <button
        type="button"
        className="compare-open"
        aria-haspopup="dialog"
        title={tr('Сравнить ответы ·') + ' ' + fork.title}
        onClick={() => {
          setOther(undefined)
          fail('')
          show(true)
        }}
      >
        {tr('⇄ Сравнить')}
      </button>
      {visible &&
        createPortal(
          <Modal id="compareAnswers" title={tr('Сравнить ответы')} close={() => show(false)}>
            <p className="comparison-question">{current.question}</p>
            {second && second.question === current.question ? (
              <Visuals.Provider value={null}>
                <div className="comparison-columns">
                  <Answer label={tr('Исходная ветка')} turn={parent ? current : second} />
                  <Answer label={tr('Новая ветка')} turn={parent ? second : current} />
                </div>
              </Visuals.Provider>
            ) : (
              <p role="status">
                {error ||
                  (!other
                    ? tr('Загружаю ответ…')
                    : second
                      ? tr('После развилки заданы разные вопросы.')
                      : parent
                        ? tr('В новой ветке ещё нет ответа.')
                        : tr('Вернитесь в исходную ветку и отправьте тот же вопрос из черновика.'))}
              </p>
            )}
          </Modal>,
          document.body,
        )}
    </>
  )
}
