import { createPortal } from 'react-dom'
import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
} from 'react'
import { tr } from '../i18n'
import type { DialogueScene } from '../api/owner'
import { DialogueStudio, palette } from './DialogueStudio'
import type { Threads } from '../state/threads'
import { Modal } from '../components/Modal'
import { cardText, discussCard } from './ArtBox'
import type { Actions } from './Editor'
import { ArtFigure } from './ArtFigure'
import { useArtStream, type Program, type ArtBookmark } from './useArtStream'
import './art-stream.css'

type StartDialogue = (topic: string, scene: DialogueScene) => void
type Props = {
  threads: Threads
  model: string
  started: (mark: ArtBookmark) => void
  close: () => void
  resume?: ArtBookmark
  fork: Actions['fork']
}

export default function ArtStream(props: Props) {
  const [program, select] = useState<Program>(props.resume?.program ?? { live: false })
  const [subject, edit] = useState(props.resume?.program.topic ?? '')
  const [reading, read] = useState(() => props.resume?.reading ?? matchMedia('(max-width: 740px)').matches)
  useLayoutEffect(() => {
    const previous = document.title
    document.title = 'Kepos · Flow'
    return () => {
      document.title = previous
    }
  }, [])
  const start: StartDialogue = (topic, scene) => {
    edit(topic)
    select({ live: true, dialogue: true, topic, scene, restart: (program.restart ?? 0) + 1 })
  }
  return createPortal(
    <Modal
      id="artStream"
      title={tr('Поток')}
      close={props.close}
      tools={
        <div className="art-options">
          <div className="art-modes">
            <button aria-pressed={!program.live} onClick={() => select({ live: false })}>
              {tr('Коллекция')}
            </button>
            <button
              aria-pressed={program.live && !program.dialogue}
              title={props.model}
              onClick={() => select({ live: true })}
            >
              {tr('Модель')}
            </button>
            <button
              aria-pressed={!!program.dialogue}
              title={props.model}
              onClick={() => {
                if (!program.dialogue) select({ live: true, dialogue: true })
              }}
            >
              {tr('Диалог')}
            </button>
          </div>
          <button
            className="art-type"
            aria-pressed={reading}
            aria-label={tr('Только текст')}
            title={tr('Только текст')}
            onClick={() => read(!reading)}
          >
            Aa
          </button>
        </div>
      }
    >
      {program.live && !program.dialogue && (
        <form
          className="art-subject"
          onSubmit={(e) => {
            e.preventDefault()
            select({ ...program, topic: subject.trim() || undefined, restart: (program.restart ?? 0) + 1 })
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
      {program.dialogue && !program.topic ? (
        <DialogueStudio topic={subject} model={props.model} start={start} />
      ) : (
        <Player
          key={JSON.stringify(program)}
          start={start}
          {...props}
          program={program}
          reading={reading}
          resume={program === props.resume?.program ? props.resume : undefined}
        />
      )}
    </Modal>,
    document.body,
  )
}

function Player({
  threads,
  model,
  started,
  resume,
  program,
  reading,
  fork,
  start,
}: Props & { program: Program; reading: boolean; start: StartDialogue }) {
  const [panel, setPanel] = useState<'scene' | 'lines'>()
  const back = () => setPanel(undefined)
  useLayoutEffect(() => {
    if (!panel) return
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        setPanel(undefined)
      }
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [panel])
  const stage = useRef<HTMLDivElement>(null)
  const [draft, write] = useState('')
  const touch = useRef<{ x: number; y: number; slide?: number } | undefined>(undefined)
  useLayoutEffect(() => stage.current?.focus(), [panel])
  const flow = useArtStream(threads.api, model, program, resume, !!panel)
  const { chat, mode, busy, pending } = useSyncExternalStore(threads.subscribe, threads.snapshot)
  if (panel === 'scene')
    return (
      <DialogueStudio
        topic={program.topic ?? ''}
        initial={program.scene}
        model={model}
        start={start}
        cancel={back}
      />
    )
  if (panel === 'lines') return <DialogueLog flow={flow} back={back} />
  const last = chat.turns.at(-1)
  const canFork =
    mode === 'chat' &&
    !busy &&
    !pending &&
    chat.id &&
    last &&
    last.branch === chat.branch &&
    last.id !== 'unsaved' &&
    last.answer.trim()
  const { card, topic, playing, paused, move, toggle, save, saved, progress, failure, waiting } = flow
  const kind = card?.accent ?? 0
  const color = palette[kind] ?? palette[0]
  function discuss() {
    if (!card) return
    if (!paused) toggle()
    discussCard(threads, card, flow.report, () => started(flow.bookmark(reading)))
  }
  function branch() {
    if (!card || !canFork || !last) return
    const quote = last.answer.trim().slice(0, 500)
    fork(
      { at: last.id, side: 'answer', start: last.answer.length - last.answer.trimStart().length, quote },
      undefined,
      cardText(card),
    )
    started(flow.bookmark(reading))
  }
  function deeper() {
    if (!card || topic) return
    flow.changeTopic(['Открытие', 'За горизонтом'].includes(card.topic) ? card.title : card.topic)
  }
  function shortcut(e: KeyboardEvent) {
    if (
      e.target instanceof HTMLInputElement ||
      (e.target instanceof HTMLElement && e.target.closest('details'))
    )
      return
    if (e.ctrlKey || e.altKey || e.metaKey || e.nativeEvent.isComposing) return
    if (e.code === 'ArrowRight') move(1)
    else if (e.code === 'ArrowLeft') move(-1)
    else if (e.code === 'ArrowDown' && !program.dialogue) deeper()
    else if (e.code === 'ArrowUp' && topic && !program.dialogue) flow.changeTopic()
    else if (e.code === 'KeyS') void save()
    else if (e.target instanceof HTMLButtonElement) return
    else if (e.code === 'Space') toggle()
    else if (e.code === 'Enter') discuss()
    else return
    e.preventDefault()
  }
  const visible =
    card && !reading && !flow.revealed && !paused ? Math.floor(progress * card.durationSecs * 34) : Infinity
  const status = failure
    ? failure
    : waiting
      ? program.live
        ? program.dialogue
          ? tr('Готовится реплика…')
          : tr('Модель готовит карточку…')
        : tr('Загрузка…')
      : paused
        ? tr('Пауза')
        : topic || (program.live ? tr('Локальная модель') : tr('Коллекция · по кругу'))
  return (
    <div
      className={'art-player' + (reading ? ' art-reading' : '') + (program.dialogue ? ' art-dialogue' : '')}
      style={{ '--tone': color } as CSSProperties}
      ref={stage}
      data-focus
      tabIndex={-1}
      onKeyDown={shortcut}
      onClick={(e) => {
        if (e.detail && !(e.target as Element).closest('input,details'))
          stage.current?.focus({ preventScroll: true })
      }}
    >
      {program.dialogue && (
        <div className="scene-nav">
          <button onClick={() => setPanel('scene')}>{tr('Настроить сцену')}</button>
          <button onClick={() => setPanel('lines')} disabled={!card}>
            {tr('Ход беседы')} · {flow.seen.length}
          </button>
        </div>
      )}
      <div
        className="art-stage"
        onTouchStart={(e) => {
          const point = e.touches[0]
          touch.current =
            e.touches.length === 1 && !(e.target as Element).closest('button,details')
              ? { x: point.clientX, y: point.clientY, slide: flow.number }
              : undefined
        }}
        onTouchCancel={() => {
          touch.current = undefined
        }}
        onTouchEnd={(e) => {
          const from = touch.current
          touch.current = undefined
          if (!from || !card || waiting || from.slide !== flow.number || !window.getSelection()?.isCollapsed)
            return
          const dx = e.changedTouches[0].clientX - from.x
          const dy = e.changedTouches[0].clientY - from.y
          if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx < 0 ? 1 : -1)
        }}
      >
        {!reading && <ArtFigure kind={kind} color={color} playing={playing} />}
        {card ? (
          <article>
            <div className="art-index">
              <b>{String(flow.number).padStart(3, '0')}　/</b> <span>{card.topic}</span>
            </div>
            {program.dialogue && flow.previous && (
              <div className="art-prior">
                <b>{flow.previous.title}</b> {flow.previous.body}
              </div>
            )}
            {flow.cue && (
              <div className="art-prior art-listener">
                <b>{tr('Ваша реплика')}</b> {flow.cue}
              </div>
            )}
            <h3>{card.title}</h3>
            {program.scene && (
              <div className="scene-identity">{program.scene.participants[card.accent]?.role}</div>
            )}
            <p className="art-body">
              <span className="art-readable">{card.body}</span>
              <span aria-hidden>{card.body.slice(0, visible)}</span>
              <span className="art-unread" aria-hidden>
                {card.body.slice(visible)}
              </span>
            </p>
            <div className="art-source">— {card.source}</div>
            {flow.preview !== undefined && (
              <details
                className="art-preview"
                key={flow.number}
                onToggle={(e) => {
                  if (e.currentTarget.open && !paused) toggle()
                }}
              >
                <summary>{tr('Размышления модели')}</summary>
                <p>{flow.preview || tr('Модель не передала размышления.')}</p>
              </details>
            )}
            <div className="art-actions">
              <button
                onClick={save}
                aria-pressed={saved}
                title="S"
                aria-label={saved ? tr('В избранном') : tr('Сохранить')}
              >
                <span aria-hidden>{saved ? '★' : '☆'}</span> {saved ? tr('В избранном') : tr('Сохранить')}
              </button>
              <button onClick={discuss} title="Enter">
                {tr('Обсудить')} <span aria-hidden>↗</span>
              </button>
              {canFork && (
                <button onClick={branch} title={tr('Ветка от последнего ответа') + ' · ' + chat.title}>
                  <svg
                    width="15"
                    height="16"
                    viewBox="0 0 16 16"
                    stroke="var(--tone)"
                    strokeWidth="1.5"
                    fill="none"
                    aria-hidden
                  >
                    <path d="M4 5v8M4 11c0-5 8-1 8-6" />
                    <circle cx="4" cy="3" r="2" />
                    <circle cx="12" cy="3" r="2" />
                  </svg>{' '}
                  {tr('Ветка')}
                </button>
              )}
            </div>
            {flow.notice && <div role="alert">{flow.notice}</div>}
          </article>
        ) : (
          <div className="art-loading">{topic || (program.live ? model : tr('Коллекция'))}</div>
        )}
      </div>
      {program.dialogue && card && (
        <form
          className="art-subject art-inject"
          onSubmit={(e) => {
            e.preventDefault()
            if (!draft.trim() || !flow.atEnd) return
            flow.inject(draft)
            write('')
            stage.current?.focus({ preventScroll: true })
          }}
        >
          {flow.atEnd ? (
            <>
              <input
                aria-label={tr('Ваша реплика')}
                placeholder={tr('Добавьте вопрос или идею…')}
                maxLength={240}
                value={draft}
                onChange={(e) => write(e.target.value)}
                onFocus={() => {
                  if (!paused) toggle()
                }}
              />
              <button disabled={!draft.trim()}>{tr('Вмешаться')}</button>
            </>
          ) : (
            <span>{tr('Вернитесь к последней реплике, чтобы вмешаться.')}</span>
          )}
        </form>
      )}
      {flow.pendingCue && (
        <div className="art-pending">
          {tr('Ваша реплика')} · {flow.pendingCue}
        </div>
      )}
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
        <div className="art-switches">
          {program.live && (
            <button
              className="art-think"
              aria-pressed={flow.thinking}
              onClick={flow.toggleThinking}
              title={tr('Запросить размышления для следующих реплик. Генерация может занять больше времени.')}
            >
              {tr('Размышления')} {flow.thinking ? '●' : '○'}
            </button>
          )}
          {!program.dialogue && (
            <button
              className="art-axis"
              disabled={!card}
              onClick={() => (topic ? flow.changeTopic() : deeper())}
            >
              {topic ? tr('Все темы') : tr('Ещё по теме')} <span aria-hidden>{topic ? '↑' : '↓'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function DialogueLog({
  flow,
  back,
}: {
  flow: Pick<ReturnType<typeof useArtStream>, 'seen' | 'position' | 'revisit'>
  back: () => void
}) {
  const selected = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => selected.current?.focus(), [])
  return (
    <section className="scene-lines">
      <div className="scene-nav">
        <span>
          {tr('Ход беседы')} · {flow.seen.length}
        </span>
        <button onClick={back}>{tr('Вернуться')}</button>
      </div>
      <div className="scene-log">
        {flow.seen.map(({ number, card, cue }, i) => (
          <div key={number}>
            {cue && (
              <p className="art-listener">
                {tr('Ваша реплика')} · {cue}
              </p>
            )}
            <button
              type="button"
              aria-current={i === flow.position ? 'step' : undefined}
              ref={i === flow.position ? selected : undefined}
              onClick={() => {
                flow.revisit(i)
                back()
              }}
            >
              <span style={{ color: palette[card.accent] }}>
                {String(number).padStart(3, '0')}　{card.title}
              </span>
              {card.body}
            </button>
          </div>
        ))}
      </div>
    </section>
  )
}
