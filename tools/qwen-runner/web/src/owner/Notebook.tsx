import { markerOf, markerLabels } from '../../../kepos/markers.mjs'
import { memo, useLayoutEffect, useRef } from 'react'
import type { Anchor, Note } from '../api/owner'
import type { ThreadState, Threads } from '../state/threads'
import { byParent } from '../state/tree'
import type { Actions } from './Editor'

type Props = {
  notes: Note[]
  temporary: ThreadState['temporary']
  discard: Threads['discard']
  close: () => void
  actions: Actions
  jump: (anchor: Anchor) => void
}

export const Notebook = memo(function Notebook({ notes, temporary, discard, close, actions, jump }: Props) {
  const tree = byParent(notes)
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    list.current?.lastElementChild?.scrollIntoView({ block: 'nearest' })
  }, [notes.length, temporary.length])
  function note(n: Note, depth: number) {
    const children = tree.get(n.id)
    const marker = markerOf(n)
    return (
      <div className="note" data-marker={marker} key={n.id}>
        {!n.parent && <small>{marker === 'note' ? 'Заметка' : 'Мысль · ' + markerLabels[marker]}</small>}
        {!n.parent && (
          <button className="quote" onClick={() => jump(n)}>
            {n.quote}
          </button>
        )}
        {(n.parent || n.text !== n.quote || marker === 'note') && <div className="body">{n.text}</div>}
        <div className="actions">
          <button onClick={() => actions.annotate(n, 'reply')}>Ответить</button>
          <button onClick={() => actions.fork(n)}>Ветка</button>
          <button onClick={() => actions.annotate(n, 'edit')}>Править</button>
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
        <h2>Заметки</h2>
        <button className="close icon" id="hideNotes" aria-label="Закрыть заметки" onClick={close}>
          ✕
        </button>
      </div>
      <p>«Мысль» сохраняет цитату, «Заметка» добавляет ваш комментарий. Обе видны на дереве только вам.</p>
      <div id="threads" ref={list}>
        {tree.get('')?.map((n) => note(n, 0))}
        {temporary.map((n, i) => (
          <div key={i} className="note draft">
            <small>{n.waiting ? 'ПОСЛЕ ОТВЕТА' : 'НЕ СОХРАНЕНО'}</small>
            <p className="quote">{n.quote}</p>
            {(n.text !== n.quote || !n.marker) && <div className="body">{n.text}</div>}
            {!n.waiting && <p>Скопируйте текст до выхода из беседы.</p>}
            <button onClick={() => discard(n)}>Убрать</button>
          </div>
        ))}
      </div>
    </section>
  )
})
