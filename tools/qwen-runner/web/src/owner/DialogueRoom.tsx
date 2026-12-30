import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react'
import { tr } from '../i18n'
import type { DialogueScene } from '../api/owner'
import type { Threads } from '../state/threads'
import type { Actions } from './Editor'
import { DialogueDownloads } from './DialogueLibrary'
import { DialogueReactor } from './DialogueReactor'
import { DialogueStudio, palette, type StartDialogue } from './DialogueStudio'
import type { Program, ArtBookmark } from './useArtStream'
import { useCardActions } from './useCardActions'
import { useDialogue, type Trace } from './useDialogue'
import './dialogue-room.css'

type Props = {
  threads: Threads
  model: string
  program: Program
  topic: string
  scene: DialogueScene
  reading: boolean
  started: (mark: ArtBookmark) => void
  resume?: ArtBookmark
  fork: Actions['fork']
  library: (mark: ArtBookmark) => void
  start: StartDialogue
}

function Clock({ trace }: { trace: Trace }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (trace.elapsed !== undefined) return
    const timer = window.setInterval(() => tick((t) => t + 1), 1000)
    return () => clearInterval(timer)
  }, [trace.started, trace.elapsed])
  return (
    <span>
      {trace.elapsed !== undefined
        ? (trace.elapsed / 1000).toFixed(1)
        : Math.floor((performance.now() - trace.started) / 1000)}{' '}
      {tr('с')}
    </span>
  )
}

function Participant({
  person,
  index,
  room,
  reading,
  expanded,
  select,
}: {
  person: DialogueScene['participants'][number]
  index: number
  room: ReturnType<typeof useDialogue>
  reading: boolean
  expanded: boolean
  select: () => void
}) {
  const active = room.activity?.speaker === index
  const trace = active ? room.activity!.trace : room.traces[index]
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (expanded && panel.current) panel.current.scrollTop = 0
  }, [expanded, trace?.started])
  const stage = active
    ? trace.fallback
      ? tr('Готовит ответ…')
      : tr('Думает…')
    : room.next === index
      ? room.paused
        ? tr('Пауза')
        : tr('На очереди')
      : tr('Слушает')
  const color = palette[index]
  return (
    <section
      className="dialogue-person"
      data-active={active}
      style={{ '--voice': color, '--order': index } as CSSProperties}
    >
      <button
        type="button"
        className="dialogue-portrait"
        aria-expanded={expanded}
        aria-controls={'trace-' + index}
        title={person.role}
        onClick={select}
      >
        {!reading && <DialogueReactor index={index} color={color} active={active} />}
        <strong>{person.name}</strong>
        {!reading && <span className="dialogue-role">{person.role}</span>}
        <span className="dialogue-state">
          {stage} {active && <Clock trace={trace} />} <span aria-hidden>{expanded ? '⌃' : '⌄'}</span>
        </span>
      </button>
      <div id={'trace-' + index} className="dialogue-trace" hidden={!expanded} ref={panel}>
        <div>
          <b>{person.name}</b> {expanded && trace && <Clock trace={trace} />}
        </div>
        <strong>{tr('Размышления модели')}</strong>
        {room.thinking ? (
          <>
            {trace?.fallback && (
              <p>
                {active ? tr('Повтор без размышлений.') : tr('Первая попытка. Ответ получен при повторе.')}
              </p>
            )}
            <p className="dialogue-excerpt">
              {trace?.text ||
                (active
                  ? tr('Ожидание фрагмента…')
                  : trace
                    ? tr('Модель не передала размышления.')
                    : tr('Здесь появится фрагмент при следующем ходе.'))}
              {trace?.truncated ? '…' : ''}
            </p>
          </>
        ) : (
          <button type="button" onClick={room.toggleThinking}>
            {tr('Включить размышления')}
          </button>
        )}
        <p className="dialogue-bio">{person.role}</p>
        {person.goal && (
          <p>
            <b>{tr('Личная цель')}</b> · {person.goal}
          </p>
        )}
      </div>
    </section>
  )
}

export function DialogueRoom({
  threads,
  model,
  program,
  scene,
  topic,
  reading,
  resume,
  start,
  started,
  library,
  fork,
}: Props) {
  const [exporting, share] = useState(false)
  const [editing, edit] = useState(false)
  const [draft, write] = useState(resume?.draft ?? '')
  const [expanded, expand] = useState<number>()
  const room = useDialogue(
    threads.api,
    model,
    topic,
    scene,
    editing,
    !!program.thinking,
    program.archiveId,
    resume,
  )
  const { seen, saved, paused, cue, activity, failure } = room
  const bookmark = (): ArtBookmark => ({
    program,
    reading,
    session: room.session,
    seen,
    saved,
    topic,
    position: seen.length - 1,
    draft,
    pendingCue: cue,
  })
  const { canFork, chatTitle, discuss, branch } = useCardActions(threads, fork, room.report, room.pause, () =>
    started(bookmark()),
  )
  const anchor = useRef<{ top: number; height: number } | undefined>(undefined)
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const scrollPosition = useRef(0)
  const [away, setAway] = useState(false)
  const last = seen.at(-1)
  function toEnd() {
    follow.current = true
    setAway(false)
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }
  useLayoutEffect(() => {
    if (!editing && log.current) {
      log.current.focus({ preventScroll: true })
      if (!follow.current) log.current.scrollTop = scrollPosition.current
    }
  }, [editing])
  useLayoutEffect(() => {
    if (!room.loading && anchor.current && log.current) {
      log.current.scrollTop = anchor.current.top + log.current.scrollHeight - anchor.current.height
      anchor.current = undefined
    }
  }, [room.loading])
  useLayoutEffect(() => {
    if (follow.current) toEnd()
  }, [last, cue, editing, reading, expanded, !!activity, failure])
  useLayoutEffect(() => {
    if (!editing && expanded === undefined && !exporting) return
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        if (editing) edit(false)
        else if (exporting) share(false)
        else expand(undefined)
      }
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [editing, expanded, exporting])

  function shortcut(event: KeyboardEvent) {
    if (
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.nativeEvent.isComposing ||
      (event.target as Element).closest('input,button')
    )
      return
    if (event.code === 'Space') room.toggle()
    else if (event.code === 'ArrowRight' && !activity && !room.stepping) room.step()
    else if (event.code === 'KeyS' && last) void room.save(last.card)
    else if (event.code === 'Enter' && last) discuss(last.card)
    else return
    event.preventDefault()
  }

  if (editing)
    return (
      <DialogueStudio
        topic={topic}
        initial={scene}
        initialThinking={room.thinking}
        initialStore={!!program.archiveId}
        model={model}
        start={start}
        cancel={() => edit(false)}
      />
    )
  const status = activity
    ? scene.participants[activity.speaker].name +
      ' · ' +
      (activity.trace.fallback ? tr('Готовит ответ…') : tr('Думает…'))
    : paused
      ? tr('Пауза')
      : tr('На очереди') + ' · ' + scene.participants[room.next].name
  const pauseLabel = paused ? tr('Продолжить') : tr('Пауза')
  return (
    <div className={'dialogue-room' + (reading ? ' dialogue-text' : '')} onKeyDown={shortcut}>
      <div className="dialogue-heading">
        <div className="dialogue-topic">{topic}</div>
        <div className="dialogue-meta">
          <span>{model}</span> <span>·</span>{' '}
          <button
            onClick={() => {
              share(false)
              edit(true)
            }}
          >
            {tr('Настроить сцену')}
          </button>
          <button onClick={() => library(bookmark())}>{tr('История диалогов')}</button>
          {program.archiveId && last && !room.stale && (
            <button aria-expanded={exporting} onClick={() => share(!exporting)}>
              {tr('Экспорт')} <span aria-hidden>⌄</span>
            </button>
          )}
        </div>
        {program.archiveId && exporting && (
          <div className="dialogue-export">
            <DialogueDownloads api={threads.api} id={program.archiveId} topic={topic} />
          </div>
        )}
      </div>
      <div className="dialogue-stage" style={{ '--count': scene.participants.length } as CSSProperties}>
        {[0, 1].map((side) => (
          <aside className="dialogue-rail" key={side}>
            {scene.participants.map(
              (person, index) =>
                index % 2 === side && (
                  <Participant
                    key={index}
                    person={person}
                    index={index}
                    room={room}
                    reading={reading}
                    expanded={expanded === index}
                    select={() => expand(expanded === index ? undefined : index)}
                  />
                ),
            )}
          </aside>
        ))}
        <div className="dialogue-center">
          <div
            role="log"
            aria-label={tr('Ход беседы')}
            className="dialogue-log"
            ref={log}
            tabIndex={0}
            data-focus
            onScroll={(e) => {
              const node = e.currentTarget
              scrollPosition.current = node.scrollTop
              follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 52
              setAway(!follow.current)
            }}
          >
            {room.earlier && (
              <button
                className="dialogue-earlier"
                disabled={room.loading}
                onClick={() => {
                  const node = log.current
                  if (!node || !room.earlier) return
                  follow.current = false
                  anchor.current = { top: node.scrollTop, height: node.scrollHeight }
                  room.earlier()
                }}
              >
                {room.loading ? tr('Загрузка…') : tr('Загрузить предыдущие реплики')}
              </button>
            )}
            {!room.earlier && scene.setting && <p className="dialogue-setting">{scene.setting}</p>}
            {seen.map(({ card, cue, number }) => (
              <Fragment key={number}>
                {cue && (
                  <div className="dialogue-cue">
                    <b>{tr('Ваша реплика')}</b>
                    {cue}
                  </div>
                )}
                <article
                  className="dialogue-line"
                  style={{ '--voice': palette[card.accent] } as CSSProperties}
                >
                  <div className="dialogue-by">
                    <b>{card.title}</b>
                    <span>{String(number).padStart(3, '0')}</span>
                    <button
                      onClick={() => void room.save(card)}
                      aria-pressed={saved.has(card)}
                      aria-label={saved.has(card) ? tr('В избранном') : tr('Сохранить')}
                      title={tr('Сохранить')}
                    >
                      {saved.has(card) ? '★' : '☆'}
                    </button>
                    <button onClick={() => discuss(card)}>
                      {tr('Обсудить')} <span aria-hidden>↗</span>
                    </button>
                    {canFork && (
                      <button
                        onClick={() => branch(card)}
                        title={tr('Ветка от последнего ответа') + ' · ' + chatTitle}
                      >
                        {tr('Ветка')}
                      </button>
                    )}
                  </div>
                  <p>{card.body}</p>
                </article>
              </Fragment>
            ))}
            {cue && (
              <div className="dialogue-cue">
                <b>{tr('Ваша реплика')}</b>
                {cue}
              </div>
            )}
          </div>
          {away && (
            <button className="dialogue-jump" onClick={toEnd}>
              ↓ {tr('К последней реплике')}
            </button>
          )}
          {room.notice && <div role="alert">{room.notice}</div>}
          <div className="dialogue-controls">
            {room.stale ? (
              <>
                <div role="alert">{failure}</div>
                <button onClick={() => library(bookmark())}>{tr('История диалогов')}</button>
              </>
            ) : (
              <>
                <div role="status" style={{ color: activity ? palette[activity.speaker] : undefined }}>
                  {failure || status}
                </div>
                <button
                  className="art-think"
                  aria-pressed={room.thinking}
                  onClick={room.toggleThinking}
                  title={tr(
                    'Запросить размышления для следующих реплик. Генерация может занять больше времени.',
                  )}
                >
                  {tr('Размышления')} {room.thinking ? '●' : '○'}
                </button>
                {failure && <button onClick={room.again}>{tr('Повторить')}</button>}
                {(!failure || !paused) && (
                  <button aria-label={pauseLabel} title={pauseLabel} onClick={room.toggle}>
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                      <path d={paused ? 'M4 1L15 8L4 15Z' : 'M3 2H6V14H3ZM10 2H13V14H10Z'} />
                    </svg>
                  </button>
                )}
                {!failure && (
                  <button
                    aria-label={tr('Следующая реплика')}
                    title={tr('Следующая реплика')}
                    disabled={!!activity || room.stepping}
                    onClick={room.step}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                      <path d="M2 2L11 8L2 14ZM12 2H14V14H12Z" />
                    </svg>
                  </button>
                )}
              </>
            )}
          </div>
          <form
            className="dialogue-input"
            onSubmit={(event) => {
              event.preventDefault()
              if (!draft.trim() || cue || room.stale || room.loading) return
              room.inject(draft)
              write('')
              toEnd()
              log.current?.focus({ preventScroll: true })
            }}
          >
            <input
              aria-label={tr('Ваша реплика')}
              placeholder={tr('Добавьте вопрос или идею…')}
              maxLength={240}
              value={draft}
              onChange={(event) => {
                write(event.target.value)
                if (!cue) room.pause()
              }}
            />
            <span
              className="dialogue-saved"
              title={
                program.archiveId
                  ? tr('Диалог сохраняется отдельно от чатов.')
                  : tr('Этот диалог не сохранится.')
              }
            >
              {room.stale
                ? ''
                : program.archiveId
                  ? last
                    ? '✓ ' + tr('Сохранено')
                    : null
                  : tr('Без сохранения')}
            </span>
            <button
              aria-label={tr('Вмешаться')}
              title={tr('Вмешаться')}
              disabled={!draft.trim() || !!cue || room.stale || room.loading}
            >
              ↑
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}
