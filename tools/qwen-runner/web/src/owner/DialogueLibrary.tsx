import { useEffect, useRef, useState } from 'react'
import type { DialogueRecord, DialogueSummary, OwnerApi } from '../api/owner'
import { describe } from '../api/transport'
import { dateFormatter, tr } from '../i18n'
import { dialogueSnapshot, downloadDialogue, readDialogue } from './dialogueArchive'
import './dialogue-library.css'

const date = dateFormatter({ dateStyle: 'medium', timeStyle: 'short' })

function Privacy() {
  return (
    <p className="dialogue-privacy">
      {tr(
        'В файле будут роли, личные цели, ваши реплики и параметры модели. Текст размышлений не сохраняется.',
      )}
    </p>
  )
}

type DownloadProps = { api: OwnerApi; id: string; topic: string; compact?: boolean }
export function DialogueDownloads({ api, id, topic, compact }: DownloadProps) {
  const operation = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, report] = useState('')
  useEffect(() => () => operation.current?.abort(), [api, id])

  async function save(format: 'json' | 'md') {
    const controller = new AbortController()
    operation.current = controller
    setBusy(true)
    report('')
    try {
      const doc = await dialogueSnapshot(api, id, controller.signal)
      if (!controller.signal.aborted) downloadDialogue(doc, format)
    } catch (e) {
      if (!controller.signal.aborted) report(describe(e))
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return (
    <div className="dialogue-downloads" role="group" aria-label={topic} aria-busy={busy}>
      {!compact && <Privacy />}
      <button type="button" disabled={busy} aria-label={tr('Скачать JSON')} onClick={() => void save('json')}>
        JSON
      </button>
      <button
        type="button"
        disabled={busy}
        aria-label={tr('Скачать Markdown')}
        onClick={() => void save('md')}
      >
        Markdown
      </button>
      {busy && <span role="status">{tr('Загрузка…')}</span>}
      {error && <span role="alert">{error}</span>}
    </div>
  )
}

type Props = {
  onRemoved?: (id: string) => void
  api: OwnerApi
  back: () => void
  open: (record: DialogueRecord) => void
}
export function DialogueLibrary({ api, back, open, onRemoved }: Props) {
  const [query, search] = useState('')
  const [items, setItems] = useState<DialogueSummary[]>([])
  const [before, setBefore] = useState<number>()
  const [busy, setBusy] = useState<'list' | 'read' | 'remove' | undefined>('list')
  const [confirm, ask] = useState<string>()
  const [error, report] = useState('')
  const operation = useRef<AbortController | null>(null)

  async function run(kind: 'list' | 'read' | 'remove', act: (signal: AbortSignal) => Promise<void>) {
    operation.current?.abort()
    const controller = new AbortController()
    operation.current = controller
    setBusy(kind)
    report('')
    try {
      await act(controller.signal)
    } catch (e) {
      if (!controller.signal.aborted) report(describe(e))
    } finally {
      if (!controller.signal.aborted) setBusy(undefined)
    }
  }

  function load(cursor?: number) {
    return run('list', async (signal) => {
      const page = await api.call(
        '/art/dialogues',
        { action: 'list', query: query.trim(), before: cursor },
        signal,
      )
      signal.throwIfAborted()
      if (!('items' in page)) throw Error(tr('Не удалось получить все данные.'))
      setItems((old) => (cursor === undefined ? page.items : [...old, ...page.items]))
      setBefore(page.more ? page.items.at(-1)?.seq : undefined)
    })
  }

  useEffect(() => {
    ask(undefined)
    setBusy('list')
    setItems([])
    setBefore(undefined)
    report('')
    const handle = window.setTimeout(() => void load(), query ? 180 : 0)
    return () => {
      window.clearTimeout(handle)
      operation.current?.abort()
    }
  }, [api, query])

  function show(id: string) {
    void run('read', async (signal) => open(await readDialogue(api, id, signal)))
  }
  function remove(id: string) {
    void run('remove', async (signal) => {
      const result = await api.call('/art/dialogues', { action: 'remove', id, confirm: true }, signal)
      signal.throwIfAborted()
      if (!('removed' in result) || !result.removed) throw Error(tr('Не удалось получить все данные.'))
      onRemoved?.(id)
      ask(undefined)
      setItems((old) => old.filter((item) => item.id !== id))
    })
  }

  return (
    <section className="dialogue-library" aria-label={tr('История диалогов')}>
      <header>
        <button type="button" className="dialogue-back" onClick={back}>
          <span aria-hidden>←</span>
          {tr('Вернуться')}
        </button>
        <h3>{tr('История диалогов')}</h3>
        <input
          type="search"
          maxLength={160}
          aria-label={tr('Поиск по диалогам')}
          placeholder={tr('Поиск по диалогам')}
          value={query}
          disabled={busy === 'read' || busy === 'remove'}
          onChange={(e) => search(e.target.value)}
        />
      </header>
      {error && (
        <div role="alert">
          {error}
          {!items.length && (
            <button type="button" onClick={() => void load()}>
              {tr('Повторить')}
            </button>
          )}
        </div>
      )}
      <div className="dialogue-shelf" aria-busy={!!busy}>
        {items.map((item) => (
          <article key={item.id}>
            <button type="button" className="dialogue-open" onClick={() => show(item.id)} disabled={!!busy}>
              <span className="dialogue-stamp">
                <time dateTime={new Date(item.updated).toISOString()}>{date(item.updated)}</time>
                <span>
                  {tr('Реплик')} · {item.count}
                </span>
              </span>
              <span className="dialogue-label">
                <strong>{item.topic}</strong>
                <span>{item.names.join(' · ')}</span>
                <small>{item.model}</small>
              </span>
            </button>
            {confirm === item.id ? (
              <div className="dialogue-remove" role="group" aria-label={item.topic}>
                <span>{tr('Удалить диалог и все его реплики?')}</span>
                <button type="button" autoFocus disabled={!!busy} onClick={() => ask(undefined)}>
                  {tr('Отмена')}
                </button>
                <button
                  type="button"
                  className="dialogue-danger"
                  disabled={!!busy}
                  onClick={() => remove(item.id)}
                >
                  {tr('Удалить навсегда')}
                </button>
              </div>
            ) : (
              <div className="dialogue-actions">
                <DialogueDownloads api={api} id={item.id} topic={item.topic} compact />
                <button
                  type="button"
                  className="dialogue-danger"
                  disabled={!!busy}
                  onClick={() => ask(item.id)}
                >
                  {tr('Удалить')}
                </button>
              </div>
            )}
          </article>
        ))}
        {!items.length && !busy && !error && before === undefined && (
          <p role="status">{query.trim() ? tr('Подходящих диалогов нет.') : tr('Диалогов пока нет.')}</p>
        )}
        {before !== undefined && (
          <button type="button" className="dialogue-more" disabled={!!busy} onClick={() => void load(before)}>
            {tr('Показать ещё')}
          </button>
        )}
        {busy && <p role="status">{tr('Загрузка…')}</p>}
      </div>
      <Privacy />
    </section>
  )
}
