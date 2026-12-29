import { tr } from '../i18n'
import { useEffect, useState } from 'react'
import type { Conversation, OwnerApi, Target } from '../api/owner'
import { describe } from '../api/transport'
import { Markdown, Visuals } from '../markdown/Markdown'

type Props = Target & { api: OwnerApi; title: string; close: () => void }
const pageSize = 8

// Keyed by conversation and branch. Read a snapshot without opening the thread,
// updating the URL, or mounting interactive diagrams inside the garden dialog.
export function GardenPreview({ api, id, branch, title, close }: Props) {
  const [chat, setChat] = useState<Conversation>()
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const [start, page] = useState(0)
  useEffect(() => {
    let current = true
    api.call('/read', { id, branch }).then(
      (data) => {
        if (current) setChat(data)
      },
      (failure) => {
        if (current) setError(describe(failure))
      },
    )
    return () => {
      current = false
    }
  }, [api, id, branch, attempt])

  const fork = chat?.branches.find((b) => b.id === branch)
  const turns = chat?.turns.filter((turn) => turn.branch === branch) ?? []
  const insights = new Set(chat?.notes.filter((n) => n.insight).map((n) => n.at))
  const end = Math.min(turns.length, start + pageSize)
  return (
    <section className="garden-preview" aria-label={tr('Предпросмотр беседы')}>
      <div className="garden-preview-head">
        <div>
          <small>{branch === 'root' ? tr('Основная линия') : tr('Ветка')}</small>
          <strong title={fork?.title ?? title}>{fork?.title ?? title}</strong>
        </div>
        <button className="icon" aria-label={tr('Закрыть предпросмотр')} onClick={close}>
          ✕
        </button>
      </div>
      {turns.length > pageSize && (
        <div className="garden-pages">
          <button
            aria-label={tr('Предыдущие вопросы')}
            disabled={!start}
            onClick={() => page(start - pageSize)}
          >
            ←
          </button>
          <span aria-live="polite">
            {start + 1}–{end}
            {' ' + tr('из') + ' '}
            {turns.length}
          </span>
          <button
            aria-label={tr('Следующие вопросы')}
            disabled={end === turns.length}
            onClick={() => page(end)}
          >
            →
          </button>
        </div>
      )}
      <div className="garden-reading" key={start} tabIndex={0} aria-label={tr('Текст беседы')}>
        {error ? (
          <div role="alert">
            <p>
              {tr('Не удалось прочитать беседу.') + ' '}
              {error}
            </p>
            <button
              onClick={() => {
                setError('')
                retry(attempt + 1)
              }}
            >
              {tr('Повторить')}
            </button>
          </div>
        ) : !chat ? (
          <p role="status">{tr('Загружаю беседу…')}</p>
        ) : (
          <Visuals.Provider value={null}>
            {fork && !start && <blockquote>{fork.quote}</blockquote>}
            {!turns.length && <p>{tr('В этой ветке ещё нет сохранённых ответов.')}</p>}
            {turns.slice(start, end).map((turn, i) => (
              <article key={turn.id}>
                <div className="garden-question">
                  <small>{String(start + i + 1).padStart(2, '0')}</small>
                  <div>
                    {insights.has(turn.id) && (
                      <span className="garden-star" role="img" aria-label={tr('Инсайт')} title={tr('Инсайт')}>
                        ★
                      </span>
                    )}
                    {turn.question}
                  </div>
                </div>
                <div className="content">
                  <Markdown text={turn.answer} />
                </div>
              </article>
            ))}
          </Visuals.Provider>
        )}
      </div>
    </section>
  )
}
