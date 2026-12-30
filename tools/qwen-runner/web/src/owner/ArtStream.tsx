import { createPortal } from 'react-dom'
import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { tr } from '../i18n'
import type { Threads } from '../state/threads'
import { Modal } from '../components/Modal'
import { discussCard } from './ArtBox'
import { ArtFigure } from './ArtFigure'
import { useArtStream, type Program } from './useArtStream'
import './art-stream.css'

const palette = ['#93e7bd', '#96ccff', '#ffc072', '#efabb7', '#cab2ff', '#84dfed']
type Props = { threads: Threads; model: string; started: () => void; close: () => void }

export default function ArtStream(props: Props) {
  const [program, select] = useState<Program>({ live: false })
  const [subject, edit] = useState('')
  return createPortal(
    <Modal
      id="artStream"
      title={tr('Поток')}
      close={props.close}
      tools={
        <div className="art-modes">
          <button aria-pressed={!program.live} onClick={() => select({ live: false })}>
            {tr('Коллекция')}
          </button>
          <button aria-pressed={program.live} title={props.model} onClick={() => select({ live: true })}>
            {tr('Модель')}
          </button>
        </div>
      }
    >
      {program.live && (
        <form
          className="art-subject"
          onSubmit={(e) => {
            e.preventDefault()
            select({ live: true, topic: subject.trim() || undefined })
          }}
        >
          <input
            maxLength={80}
            aria-label={tr('Своя тема')}
            placeholder={tr('Своя тема или случайный выбор')}
            value={subject}
            onChange={(e) => edit(e.target.value)}
          />
          <button>{tr('Начать')}</button>
        </form>
      )}
      <Player key={JSON.stringify(program)} {...props} program={program} />
    </Modal>,
    document.body,
  )
}

function Player({ threads, model, started, close, program }: Props & { program: Program }) {
  const stage = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => stage.current?.focus(), [])
  const flow = useArtStream(threads.api, model, program)
  const { card, topic, playing, paused, move, toggle, save, saved, progress, failure, waiting } = flow
  const kind = card?.accent ?? 0
  const color = palette[kind] ?? palette[0]
  function discuss() {
    if (!card) return
    if (!paused) toggle()
    discussCard(threads, card, flow.report, started, close)
  }
  function deeper() {
    if (!card || topic) return
    flow.changeTopic(['Открытие', 'За горизонтом'].includes(card.topic) ? card.title : card.topic)
  }
  function shortcut(e: KeyboardEvent) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.nativeEvent.isComposing) return
    if (e.code === 'ArrowRight') move(1)
    else if (e.code === 'ArrowLeft') move(-1)
    else if (e.code === 'ArrowDown') deeper()
    else if (e.code === 'ArrowUp' && topic) flow.changeTopic()
    else if (e.code === 'KeyS') void save()
    else if (e.target instanceof HTMLButtonElement) return
    else if (e.code === 'Space') toggle()
    else if (e.code === 'Enter') discuss()
    else return
    e.preventDefault()
  }
  const visible = card && !flow.revealed && !paused ? Math.floor(progress * card.durationSecs * 34) : Infinity
  const status = failure
    ? failure
    : waiting
      ? program.live
        ? tr('Модель готовит карточку…')
        : tr('Загрузка…')
      : paused
        ? tr('Пауза')
        : topic || (program.live ? tr('Локальная модель') : tr('Коллекция · по кругу'))
  return (
    <div
      className="art-player"
      style={{ '--tone': color } as CSSProperties}
      ref={stage}
      data-focus
      tabIndex={-1}
      onKeyDown={shortcut}
      onClick={(e) => {
        if (e.detail) stage.current?.focus({ preventScroll: true })
      }}
    >
      <div className="art-stage">
        <ArtFigure kind={kind} color={color} playing={playing} />
        {card ? (
          <article>
            <div className="art-index">
              {String(flow.number).padStart(3, '0')}　/　<span>{card.topic}</span>
            </div>
            <h3>{card.title}</h3>
            <p className="art-body">
              <span className="art-readable">{card.body}</span>
              <span aria-hidden>{card.body.slice(0, visible)}</span>
              <span className="art-unread" aria-hidden>
                {card.body.slice(visible)}
              </span>
            </p>
            <div className="art-source">— {card.source}</div>
            <div className="art-actions">
              <button onClick={save} aria-pressed={saved} title="S">
                <span aria-hidden>{saved ? '★' : '☆'}</span> {saved ? tr('В избранном') : tr('Сохранить')}
              </button>
              <button onClick={discuss} title="Enter">
                {tr('Обсудить')} <span aria-hidden>↗</span>
              </button>
            </div>
            {flow.notice && <div role="alert">{flow.notice}</div>}
          </article>
        ) : (
          <div className="art-loading">{topic || (program.live ? model : tr('Коллекция'))}</div>
        )}
      </div>
      <div className="art-track">
        <div style={{ transform: 'scaleX(' + progress + ')' }} />
      </div>
      <div className="art-controls">
        <div role="status">
          {status} {failure && <button onClick={flow.again}>{tr('Повторить')}</button>}
        </div>
        <div className="art-transport">
          <button
            disabled={flow.position <= 0}
            onClick={() => move(-1)}
            aria-label={tr('Предыдущая карточка')}
          >
            ←
          </button>
          <button
            disabled={!card}
            onClick={toggle}
            aria-label={paused ? tr('Продолжить') : tr('Пауза')}
            title="Space"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <path d={paused ? 'M4 1L15 8L4 15Z' : 'M3 2H6V14H3ZM10 2H13V14H10Z'} />
            </svg>
          </button>
          <button disabled={!card || waiting} onClick={() => move(1)} aria-label={tr('Следующая карточка')}>
            →
          </button>
        </div>
        <button className="art-axis" disabled={!card} onClick={() => (topic ? flow.changeTopic() : deeper())}>
          {topic ? tr('Все темы') : tr('Ещё по теме')} <span aria-hidden>{topic ? '↑' : '↓'}</span>
        </button>
      </div>
    </div>
  )
}
