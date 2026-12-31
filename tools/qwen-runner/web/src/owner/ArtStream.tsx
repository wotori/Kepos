import { createPortal } from 'react-dom'
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { tr } from '../i18n'
import type { DialogueRecord } from '../api/owner'
import { newRequestId } from '../api/native'
import { DialogueLibrary } from './DialogueLibrary'
import { dialogueSlides } from './useDialogue'
import { DialogueStudio, palette, type StartDialogue } from './DialogueStudio'
import type { ModelGuard, Models } from './useModels'
import { ResidentChoice } from './MemoryPanel'
import type { Threads } from '../state/threads'
import { Modal } from '../components/Modal'
import { useCardActions } from './useCardActions'
import { DialogueRoom } from './DialogueRoom'
import type { Actions } from './Editor'
import { useCardReading } from './useCardReading'
import { useArtFullscreen } from './useArtFullscreen'
import { useArtMotion } from './useArtMotion'
import { DiscoveryQuestion, FamiliarTopics } from './Discovery'
import { CollectionSettings } from './CollectionSettings'
import { ArtFigure } from './ArtFigure'
import { studyCard, useArtStream, type Program, type ArtBookmark } from './useArtStream'
import './art-stream.css'

type Props = {
  threads: Threads
  model: string
  started: (mark: ArtBookmark) => void
  close: () => void
  resume?: ArtBookmark
  fork: Actions['fork']
}

type StreamProps = Omit<Props, 'model'> & {
  hub: Models
  choice?: string
  selectModel: (id: string) => void
  guard?: ModelGuard
}

export default function ArtStream({ hub, choice, selectModel, guard, ...props }: StreamProps) {
  const [notice, report] = useState('')
  const [mixChoice, selectMix] = useState<string>()
  const entry = hub.models.find((m) => m.id === (choice ?? hub.model))
  const model = entry && !entry.load ? entry.id : ''

  const [program, select] = useState<Program>(props.resume?.program ?? { live: false })
  const [library, browse] = useState(false)
  const [mark, remember] = useState(props.resume)
  const [subject, edit] = useState(props.resume?.program.topic ?? '')
  const [custom, showCustom] = useState(false)
  const followTopic = useCallback((value: string) => {
    edit(value)
    showCustom(!!value)
  }, [])
  const [reading, read] = useState(
    () =>
      props.resume?.reading ??
      matchMedia('(max-width: 520px), (max-width: 740px) and (pointer: coarse)').matches,
  )
  const motion = useArtMotion()
  const fullscreen = useArtFullscreen()
  const { focused } = fullscreen
  function screenKey(e: KeyboardEvent) {
    if (e.code !== 'KeyF' && !(focused && e.key === 'Escape')) return
    if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing || e.defaultPrevented) return
    if ((e.target as Element).closest('textarea,input,select,details,[contenteditable]')) return
    e.preventDefault()
    e.stopPropagation()
    if (!e.repeat) fullscreen.toggle()
  }
  const label = focused ? tr('Выйти из полноэкранного режима') : tr('На весь экран')
  const screenButton = (
    <button
      className="art-fullscreen"
      aria-label={label}
      aria-keyshortcuts="F"
      title={label + ' · F'}
      onClick={fullscreen.toggle}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d={focused ? 'M3 9h6V3m6 0v6h6M3 15h6v6m6 0v-6h6' : 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6'} />
      </svg>
    </button>
  )
  const [textOnly, setTextOnly] = useState(!!props.resume?.program.dialogue && props.resume.reading)
  useLayoutEffect(() => {
    const previous = document.title
    document.title = 'Kepos · Flow'
    return () => {
      document.title = previous
    }
  }, [])
  useLayoutEffect(() => {
    if (!library) return
    const back = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        browse(false)
      }
    }
    document.addEventListener('keydown', back)
    return () => document.removeEventListener('keydown', back)
  }, [library])
  const start: StartDialogue = (topic, scene, thinking, store) => {
    edit(topic)
    remember(undefined)
    select({
      live: true,
      dialogue: true,
      archiveId: store ? newRequestId() : undefined,
      topic,
      scene,
      thinking,
      restart: (program.restart ?? 0) + 1,
    })
  }
  function open(record: DialogueRecord) {
    const { id, scene, topic, seed, turns } = record
    const next = { live: true, dialogue: true, archiveId: id, topic, scene }
    const seen = dialogueSlides(turns)
    remember({
      program: next,
      reading: textOnly,
      session: seed,
      topic,
      position: seen.length - 1,
      seen,
      saved: new Set(),
    })
    edit(topic)
    select(next)
    browse(false)
  }
  function showBookmark(next: ArtBookmark) {
    remember(next)
    edit(next.topic ?? '')
    read(next.reading)
    select(next.program)
    browse(false)
  }
  function discover() {
    followTopic('')
    switchMode({ live: true, discovery: true, restart: (program.restart ?? 0) + 1 })
  }
  function switchMode(next: Program) {
    remember(undefined)
    browse(false)
    select(next)
  }
  return createPortal(
    <Modal
      id="artStream"
      title={tr('Поток')}
      close={focused ? fullscreen.toggle : props.close}
      tools={
        <div className="art-options" onKeyDown={program.dialogue ? undefined : screenKey}>
          <div className="art-modes">
            <button
              aria-pressed={!program.live}
              onClick={() =>
                mark?.returnTo && !mark.returnTo.program.live
                  ? showBookmark(mark.returnTo)
                  : switchMode({ live: false })
              }
            >
              {tr('Коллекция')}
            </button>
            <button
              aria-pressed={program.live && !program.dialogue}
              title={entry?.name}
              onClick={() => switchMode({ live: true })}
            >
              {tr('Модель')}
            </button>
            <button
              aria-pressed={!!program.dialogue}
              title={hub.model}
              onClick={() => {
                if (!program.dialogue) switchMode({ live: true, dialogue: true })
                else if (library) browse(false)
              }}
            >
              {tr('Диалог')}
            </button>
          </div>
          <button
            className="art-type"
            aria-pressed={program.dialogue ? textOnly : reading}
            aria-label={tr('Только текст')}
            title={!program.dialogue && reading ? tr('Показать ASCII') : tr('Только текст')}
            onClick={() => (program.dialogue ? setTextOnly(!textOnly) : read(!reading))}
          >
            {!program.dialogue && reading ? <span>ASCII</span> : 'Aa'}
          </button>
          {!program.dialogue && !focused && screenButton}
        </div>
      }
    >
      {!program.live && (
        <CollectionSettings
          active={program.topics}
          apply={(topics) => switchMode({ live: false, topics, restart: (program.restart ?? 0) + 1 })}
        />
      )}
      {program.live && !program.dialogue && (
        <form
          className="art-subject"
          onSubmit={(e) => {
            e.preventDefault()
            if (!model) return
            if (program.discovery && !subject.trim()) return discover()
            switchMode({
              live: true,
              topic: subject.trim() || undefined,
              restart: (program.restart ?? 0) + 1,
            })
          }}
        >
          <select
            aria-label={tr('Модель потока')}
            title={entry?.name || tr('Выберите модель')}
            value={entry?.id ?? ''}
            disabled={!hub.models.length || !!hub.loading}
            onChange={(event) =>
              void hub.choose(event.target.value, { select: selectModel, notice: report, guard })
            }
          >
            {!entry && (
              <option value="" disabled>
                {tr('Выберите модель')}
              </option>
            )}
            {hub.models.map((m) => (
              <option key={m.id} value={m.id}>
                {hub.option(m)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="art-horizon"
            aria-pressed={!!program.discovery}
            onClick={discover}
            title={tr('Начать новую подборку без ввода темы')}
          >
            <span aria-hidden>✧ </span>
            {tr('За горизонтом')}
          </button>
          {program.discovery && !custom ? (
            <button type="button" className="art-custom" onClick={() => showCustom(true)}>
              {tr('Своя тема')}
            </button>
          ) : (
            <>
              <input
                maxLength={80}
                aria-label={tr('Своя тема')}
                placeholder={program.discovery ? tr('Своя тема') : tr('Своя тема или случайный выбор')}
                value={subject}
                onChange={(e) => edit(e.target.value)}
              />
              <button disabled={!model}>{tr('Начать')}</button>
            </>
          )}
        </form>
      )}
      {program.dialogue && !program.topic && (
        <div style={{ display: library ? 'none' : 'contents' }}>
          <DialogueStudio
            api={props.threads.api}
            topic={subject}
            model={hub.model}
            start={start}
            library={() => browse(true)}
          />
        </div>
      )}
      {library ? (
        <DialogueLibrary
          api={props.threads.api}
          back={() => browse(false)}
          open={open}
          onRemoved={(id) => {
            if (program.archiveId === id) {
              remember(undefined)
              select({ live: true, dialogue: true })
            }
          }}
        />
      ) : program.dialogue && program.scene && program.topic ? (
        <DialogueRoom
          key={JSON.stringify(program)}
          {...props}
          model={hub.model}
          start={start}
          library={(bookmark) => {
            remember(bookmark)
            browse(true)
          }}
          topic={program.topic}
          scene={program.scene}
          program={program}
          reading={textOnly}
          resume={program === mark?.program ? mark : undefined}
        />
      ) : (
        !program.dialogue && (
          <div
            className="art-frame"
            ref={fullscreen.frame}
            data-focus-mode={focused || undefined}
            onKeyDown={screenKey}
          >
            {focused && screenButton}
            <Player
              key={JSON.stringify(program)}
              {...props}
              model={program.live ? model : (mixChoice ?? hub.model)}
              hub={hub}
              selectModel={program.live ? selectModel : selectMix}
              blocked={
                program.live && !model
                  ? entry?.load
                    ? tr('Загрузка…')
                    : notice || tr('Выберите модель')
                  : ''
              }
              guard={guard}
              editSubject={followTopic}
              navigate={showBookmark}
              program={program}
              motion={motion}
              reading={reading}
              resume={program === mark?.program ? mark : undefined}
            />
          </div>
        )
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
  motion,
  editSubject,
  navigate,
  blocked,
  hub,
  selectModel,
  guard,
  fork,
}: Props & {
  editSubject: (value: string) => void
  navigate: (next: ArtBookmark) => void
  blocked: string
  hub: Models
  selectModel: StreamProps['selectModel']
  guard?: StreamProps['guard']
  program: Program
  reading: boolean
  motion: ReturnType<typeof useArtMotion>
}) {
  const stage = useRef<HTMLDivElement>(null)
  const touch = useRef<{ x: number; y: number; slide?: number } | undefined>(undefined)
  useLayoutEffect(() => stage.current?.focus(), [])
  const flow = useArtStream(threads.api, model, program, resume)
  const { card, topic, playing, paused, move, toggle, save, saved, progress, failure, waiting } = flow
  useLayoutEffect(() => {
    if (program.discovery) editSubject(topic ?? '')
  }, [topic, program.discovery, editSubject])
  const layout = useCardReading(flow, reading, motion.reduced)
  const page = layout.page
  const kind = card?.accent ?? 0
  const color = palette[kind] ?? palette[0]
  const { canFork, chatTitle, discuss, branch } = useCardActions(
    threads,
    fork,
    flow.report,
    () => {
      if (!paused) toggle()
    },
    () => started(flow.bookmark(reading)),
    flow.context,
  )
  function backToStream() {
    if (resume?.returnTo) navigate(resume.returnTo)
    else flow.changeTopic()
  }
  function deeper() {
    if (!card || topic) return
    if (program.discovery) return flow.changeTopic(card.topic)
    flow.changeTopic(['Открытие', 'За горизонтом'].includes(card.topic) ? card.title : card.topic)
  }
  function shortcut(e: KeyboardEvent) {
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      (e.target instanceof HTMLElement && e.target.closest('details'))
    )
      return
    if (e.ctrlKey || e.altKey || e.metaKey || e.nativeEvent.isComposing) return
    if (layout.scrollKey(e.code)) {
      e.preventDefault()
      return
    }
    if (e.code === 'ArrowRight') move(1)
    else if (e.code === 'ArrowLeft') move(-1)
    else if (e.code === 'ArrowDown') deeper()
    else if (e.code === 'ArrowUp' && topic) backToStream()
    else if (e.code === 'KeyS') void save()
    else if (e.target instanceof HTMLButtonElement) return
    else if (e.code === 'Space') toggle()
    else if (e.code === 'Enter') discuss(card)
    else return
    e.preventDefault()
  }
  function playbackStatus() {
    if (blocked || failure) return blocked || failure
    if (flow.retrying) return tr('Повторяю запрос…')
    if (waiting) return program.live || program.topics ? tr('Модель готовит карточку…') : tr('Загрузка…')
    if (paused) return tr('Пауза')
    if (topic) return topic
    if (program.topics) return tr('● Живая коллекция')
    if (program.discovery) return tr('За горизонтом')
    return program.live ? tr('Локальная модель') : tr('Коллекция · по кругу')
  }
  const status = playbackStatus()
  return (
    <div
      className={'art-player' + (page ? ' art-reading art-page' : reading ? ' art-reading' : '')}
      style={{ '--tone': color } as CSSProperties}
      ref={stage}
      data-focus
      tabIndex={-1}
      onKeyDown={shortcut}
      onClick={(e) => {
        if (e.detail && !(e.target as Element).closest('input,textarea,details'))
          stage.current?.focus({ preventScroll: true })
      }}
    >
      {program.discovery && !topic && <FamiliarTopics avoid={flow.avoid} apply={flow.setAvoid} />}
      <div
        ref={layout.viewport}
        onWheel={(e) => {
          if (e.deltaY && !e.ctrlKey) layout.takeOver()
        }}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget && e.pointerType === 'mouse') layout.takeOver()
        }}
        onTouchMove={(e) => {
          const start = touch.current
          const point = e.touches[0]
          if (
            start &&
            point &&
            Math.abs(start.y - point.clientY) > Math.max(8, Math.abs(start.x - point.clientX))
          )
            layout.takeOver()
        }}
        className="art-stage"
        onTouchStart={(e) => {
          const point = e.touches[0]
          touch.current =
            e.touches.length === 1 && !(e.target as Element).closest('button,textarea,details')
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
        {!reading && !page && (
          <div className="art-figure">
            <ArtFigure kind={kind} color={color} playing={playing && motion.enabled} />
            <button
              className="art-motion"
              aria-pressed={motion.enabled}
              aria-label={tr('Анимация ASCII')}
              title={motion.enabled ? tr('Остановить вращение') : tr('Включить вращение')}
              onClick={motion.toggle}
            >
              <span aria-hidden>{motion.enabled ? 'Ⅱ' : '▶'}</span> ASCII
            </button>
          </div>
        )}
        {card ? (
          <article>
            <div className="art-index">
              <b>{String(flow.number).padStart(3, '0')}　/</b> <span>{card.topic}</span>
            </div>
            <h3>{card.title}</h3>
            {flow.question && <p className="art-question">{flow.question}</p>}
            <p className="art-body">
              <span className="art-readable">{card.body}</span>
              <span aria-hidden className={layout.tail ? 'art-typing' : undefined}>
                {layout.shown}
              </span>
              <span className="art-unread" aria-hidden>
                {layout.tail}
              </span>
            </p>
            <div className="art-source">
              — {card.source}
              {flow.generatedBy && <span> · {flow.generatedBy}</span>}
            </div>
            {program.live && (topic || program.discovery) && (
              <DiscoveryQuestion
                key={flow.number}
                suggestion={flow.nextQuestion}
                focus={flow.pauseReading}
                send={(q) => flow.changeTopic(topic || card.topic, q)}
                disabled={!!blocked || (waiting && !failure)}
                focused={!!topic}
              />
            )}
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
              {(!program.live || (!topic && !program.discovery)) && (
                <button
                  className="art-study"
                  onClick={() => navigate(studyCard(flow.bookmark(reading)))}
                  title={tr('Продолжить эту карточку в разделе «Модель»')}
                >
                  {tr('Развить тему')} <span aria-hidden>↓</span>
                </button>
              )}
              <button onClick={() => discuss(card)} title="Enter">
                {tr('Обсудить')} <span aria-hidden>↗</span>
              </button>
              {canFork && (
                <button
                  onClick={() => branch(card)}
                  title={tr('Ветка от последнего ответа') + ' · ' + chatTitle}
                >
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
              {program.discovery && !topic && (
                <button
                  className="art-skip"
                  disabled={waiting && !failure}
                  onClick={() => (failure ? flow.again() : move(1))}
                >
                  {tr('Дальше')} <span aria-hidden>→</span>
                </button>
              )}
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
      <div className="art-controls" data-notice={!!(failure || blocked || waiting) || undefined}>
        <div role="status">
          {failure && flow.conflict ? (
            <>
              <ResidentChoice hub={hub} current={model} pick={selectModel} fallback={status} />
              {guard && <button onClick={() => guard(failure, selectModel)}>{tr('Модели в памяти')}</button>}
            </>
          ) : (
            status
          )}{' '}
          {flow.retryIn !== undefined ? (
            <span className="art-retry">
              {tr('Автоповтор через')} <span aria-live="off">{flow.retryIn}</span> {tr('с')}
            </span>
          ) : (
            failure && <button onClick={flow.again}>{tr('Повторить')}</button>
          )}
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
            disabled={!card && !paused && flow.retryIn === undefined && !flow.retrying}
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
          {(!program.discovery || topic) && (
            <button className="art-axis" disabled={!card} onClick={() => (topic ? backToStream() : deeper())}>
              {resume?.returnTo
                ? tr('К подборке')
                : program.discovery
                  ? tr('К открытиям')
                  : topic
                    ? tr('Все темы')
                    : tr('Ещё по теме')}{' '}
              <span aria-hidden>{topic ? '↑' : '↓'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
