import { useEffect, useRef, useState } from 'react'
import { Modal } from '../components/Modal'
import { dateFormatter, tr } from '../i18n'
import { describe } from '../api/transport'
import type { ArtFavorite } from '../api/owner'
import type { Threads } from '../state/threads'

const date = dateFormatter({ day: 'numeric', month: 'short', year: 'numeric' })

export function cardText(card: ArtFavorite['card']) {
  return [card.title, card.body, '— ' + card.source].join('\n')
}

export function discussCard(
  threads: Threads,
  card: ArtFavorite['card'],
  report: (error: string) => void,
  started: () => void,
  context: ArtFavorite['card'][] = [],
) {
  const draft = [
    ...context.flatMap((c) => [cardText(c), '']),
    cardText(card),
    '',
    tr('Помоги разобраться в этой идее. С чего начать?'),
  ].join('\n')
  if (!threads.startCardDraft(draft)) {
    report(tr('Сначала завершите текущую отправку или освободите черновик новой беседы.'))
    return
  }
  started()
}

export function ArtBox({
  threads,
  close,
  started,
}: {
  threads: Threads
  close: () => void
  started: () => void
}) {
  const [query, search] = useState('')
  const [topic, choose] = useState('')
  const [topics, setTopics] = useState<string[]>([])
  const [items, setItems] = useState<ArtFavorite[]>([])
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(true)
  const [confirm, ask] = useState<number>()
  const [error, report] = useState('')
  const seq = useRef(0)
  async function load(before?: number) {
    const version = ++seq.current
    setBusy(true)
    report('')
    try {
      const result = await threads.api.call('/art/favorites', { action: 'list', query, topic, before })
      if (version !== seq.current || !('items' in result)) return
      setItems((old) => (before ? [...old, ...result.items] : result.items))
      setTopics(result.topics)
      setMore(result.more)
      if (topic && !result.topics.includes(topic)) choose('')
    } catch (e) {
      if (version === seq.current) report(describe(e))
    } finally {
      if (version === seq.current) setBusy(false)
    }
  }
  useEffect(() => {
    ask(undefined)
    setBusy(true)
    setItems([])
    setMore(false)
    const timer = setTimeout(() => void load(), query ? 180 : 0)
    return () => {
      clearTimeout(timer)
      seq.current++
    }
  }, [threads, query, topic])
  async function remove(id: number) {
    setBusy(true)
    try {
      await threads.api.call('/art/favorites', { action: 'remove', id, confirm: true })
      ask(undefined)
      await load()
    } catch (e) {
      report(describe(e))
      setBusy(false)
    }
  }
  return (
    <Modal id="artBox" title={tr('Избранные карточки')} close={close}>
      <p>
        {tr(
          'Карточки хранятся отдельно. «Обсудить» откроет черновик. Беседа появится после отправки вопроса.',
        )}
      </p>
      <div className="row">
        <input
          type="search"
          maxLength={160}
          placeholder={tr('Поиск по карточкам')}
          aria-label={tr('Поиск по карточкам')}
          value={query}
          onChange={(event) => search(event.target.value)}
        />
        <select
          aria-label={tr('Тема карточки')}
          value={topic}
          onChange={(event) => choose(event.target.value)}
        >
          <option value="">{tr('Все темы')}</option>
          {topics.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="art-cards" aria-busy={busy}>
        {!items.length && !busy && !error && (
          <p>
            {query || topic
              ? tr('Подходящих карточек нет.')
              : tr('В «Потоке» или в терминале Kepos Art нажмите S, чтобы сохранить первую карточку.')}
          </p>
        )}
        {items.map((item) => (
          <article key={item.id}>
            <small>
              {item.card.topic} · {date(item.saved)}
            </small>
            <h3>{item.card.title}</h3>
            <p>{item.card.body}</p>
            <small>— {item.card.source}</small>
            <div className="row">
              {confirm === item.id ? (
                <>
                  <span>{tr('Убрать карточку из избранного?')}</span>
                  <button disabled={busy} onClick={() => ask(undefined)}>
                    {tr('Отмена')}
                  </button>
                  <button disabled={busy} onClick={() => void remove(item.id)}>
                    {tr('Удалить')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    disabled={busy}
                    onClick={() =>
                      discussCard(threads, item.card, report, () => {
                        started()
                        close()
                      })
                    }
                  >
                    {tr('Обсудить')}
                  </button>
                  <button className="minor" disabled={busy} onClick={() => ask(item.id)}>
                    {tr('Убрать из избранного')}
                  </button>
                </>
              )}
            </div>
          </article>
        ))}
        {more && (
          <button disabled={busy} onClick={() => void load(items.at(-1)?.id)}>
            {tr('Показать ещё')}
          </button>
        )}
        {busy && <p role="status">…</p>}
      </div>
    </Modal>
  )
}
