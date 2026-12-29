import { tr } from '../i18n'
import { useState, useEffect, useMemo } from 'react'
import type { OwnerApi, SearchHit, Summary } from '../api/owner'
import { Modal } from '../components/Modal'
import { describe } from '../api/transport'

export function MessageSearch({
  api,
  chats,
  visit,
  busy,
}: {
  api: OwnerApi
  chats: Summary[]
  visit: (target: SearchHit) => void
  busy: boolean
}) {
  const [opened, show] = useState(false)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [status, report] = useState('')
  const byId = useMemo(() => new Map(chats.map((c) => [c.id, c])), [chats])
  useEffect(() => {
    setHits([])
    if (!opened || !query.trim()) return
    let active = true
    report(tr('Ищу…'))
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.call('/search', { query })
        if (!active) return
        setHits(result.hits)
        report(
          result.hits.length === 100
            ? tr('Первые 100 совпадений')
            : result.hits.length
              ? ''
              : tr('Нет совпадений.'),
        )
      } catch (error) {
        if (active) report(describe(error))
      }
    }, 200)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [api, query, opened, chats])
  function close() {
    show(false)
    setQuery('')
  }
  return (
    <>
      <button
        className="minor"
        id="openSearch"
        aria-label={tr('Поиск по сообщениям')}
        title={tr('Поиск по сообщениям')}
        aria-haspopup="dialog"
        onClick={() => show(true)}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="1.8"
          aria-hidden
        >
          <circle cx="10" cy="10" r="6.8" />
          <path d="m15 15 6 6M7.5 8.5h5m-5 3h3" />
        </svg>
      </button>
      {opened && (
        <Modal id="messageSearch" title={tr('Поиск по сообщениям')} close={close}>
          <input
            data-focus
            type="search"
            value={query}
            maxLength={200}
            aria-label={tr('Текст сообщения')}
            placeholder={tr('Искать во всех вопросах и ответах')}
            onChange={(e) => setQuery(e.target.value)}
          />
          <p role="status">
            {query.trim()
              ? status
              : tr('Поиск по всей истории на этом компьютере. Заметки остаются за пределами поиска.')}
          </p>
          {hits.map((hit) => {
            const chat = byId.get(hit.id)
            const title = chat?.branches.find((b) => b.id === hit.branch)?.title
            return (
              <button
                key={hit.id + '/' + hit.turn}
                className="search-hit"
                disabled={busy}
                onClick={() => {
                  close()
                  visit(hit)
                }}
              >
                <small>
                  {chat?.label}
                  {title ? ' › ' + title : ''} · {hit.side === 'answer' ? tr('Ответ') : tr('Вопрос')}
                </small>
                {hit.snippet}
              </button>
            )
          })}
        </Modal>
      )}
    </>
  )
}
