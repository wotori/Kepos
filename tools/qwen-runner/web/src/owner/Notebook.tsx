import { nativeHost } from '../api/native'
import { tr, useLanguage, uiText, dateFormatter } from '../i18n'
import { markerOf, markerLabels } from '../../../kepos/markers.mjs'
import { memo, useLayoutEffect, useRef } from 'react'
import type { Anchor, Note } from '../api/owner'
import type { ThreadState, Threads } from '../state/threads'
import { byParent } from '../state/tree'
import type { Actions } from './Editor'
import { InsightToggle } from './selection'

const markedAt = dateFormatter({ dateStyle: 'short', timeStyle: 'short' })

type Props = {
  notes: Note[]
  temporary: ThreadState['temporary']
  discard: Threads['discard']
  close: () => void
  actions: Actions
  jump: (anchor: Anchor) => void
}

export const Notebook = memo(function Notebook({ notes, temporary, discard, close, actions, jump }: Props) {
  useLanguage()
  const tree = byParent(notes)
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    list.current?.lastElementChild?.scrollIntoView({ block: 'nearest' })
  }, [notes.length, temporary.length])
  function note(n: Note, depth: number) {
    const children = tree.get(n.id)
    const marker = markerOf(n)
    const date =
      n.insight && n.insightAt && Number.isFinite(new Date(n.insightAt).getTime())
        ? new Date(n.insightAt)
        : undefined
    const kind = n.parent ? tr('Ответ') : marker === 'note' ? tr('Заметка') : tr('Мысль')
    const remove = n.parent
      ? tr('Удалить ответ')
      : marker === 'note'
        ? tr('Удалить заметку')
        : tr('Удалить мысль')
    return (
      <div className="note" data-marker={marker} data-insight={n.insight || undefined} key={n.id}>
        <div className="note-heading">
          <small>
            {n.insight
              ? tr('Инсайт ·') + ' ' + kind
              : !n.parent && marker !== 'note'
                ? tr('Мысль ·') + ' ' + uiText(markerLabels[marker])
                : kind}
            {date && <time dateTime={date.toISOString()}>{markedAt(date)}</time>}
          </small>
          <InsightToggle active={n.insight} toggle={() => actions.toggleInsight(n)} />
          <button
            type="button"
            hidden={nativeHost}
            className="note-delete"
            title={remove}
            aria-label={remove}
            onClick={() => actions.removeNote(n)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
            </svg>
          </button>
        </div>
        {!n.parent && (
          <button className="quote" onClick={() => jump(n)}>
            {n.quote}
          </button>
        )}
        {(n.parent || n.text !== n.quote || marker === 'note') && <div className="body">{n.text}</div>}
        <div className="actions">
          <button onClick={() => actions.annotate(n, 'reply')}>{tr('Ответить')}</button>
          <button onClick={() => actions.fork(n)}>{tr('Ветка')}</button>
          <button onClick={() => actions.annotate(n, 'edit')}>{tr('Править')}</button>
        </div>
        {children && (
          <div className={depth < 5 ? 'children' : ''}>{children.map((child) => note(child, depth + 1))}</div>
        )}
      </div>
    )
  }
  return (
    <section id="notebook">
      <div className="row">
        <h2>{tr('Заметки')}</h2>
        <button className="close icon" id="hideNotes" aria-label={tr('Закрыть заметки')} onClick={close}>
          ✕
        </button>
      </div>
      <p>{tr('Звёздочкой отмечайте инсайты в мыслях и заметках. Эти пометки видны только вам.')}</p>
      <div id="threads" ref={list}>
        {tree.get('')?.map((n) => note(n, 0))}
        {temporary.map((n, i) => (
          <div key={i} className="note draft" data-insight={n.insight || undefined}>
            <small>
              {n.insight && tr('★ Инсайт ·') + ' '}
              {n.waiting ? tr('ПОСЛЕ ОТВЕТА') : tr('НЕ СОХРАНЕНО')}
            </small>
            <p className="quote">{n.quote}</p>
            {(n.text !== n.quote || !n.marker) && <div className="body">{n.text}</div>}
            {!n.waiting && <p>{tr('Скопируйте текст до выхода из беседы.')}</p>}
            <button onClick={() => discard(n)}>{tr('Убрать')}</button>
          </div>
        ))}
      </div>
    </section>
  )
})
