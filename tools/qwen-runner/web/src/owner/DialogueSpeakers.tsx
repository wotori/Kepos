import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { tr } from '../i18n'
import type { DialogueScene } from '../api/owner'
import { DialogueReactor } from './DialogueReactor'
import { palette } from './DialogueStudio'
import { speakingStatus, type useDialogue, type Trace } from './useDialogue'
import './dialogue-speakers.css'

// Opening the large portrait follows the floor. A thumbnail inspects a particular
// participant without changing the order, the current request or the transcript.
export type SpeakerDetail = 'speaker' | number

type Props = {
  scene: DialogueScene
  room: ReturnType<typeof useDialogue>
  reading: boolean
  expanded?: SpeakerDetail
  expand: (detail?: SpeakerDetail) => void
}

export function DialogueSpeakers({ scene, room, reading, expanded, expand }: Props) {
  const count = scene.participants.length
  // Keep the last speaker in view during the intermission and on pause.
  const speaker = room.activity?.speaker ?? room.seen.at(-1)?.card.accent ?? 0
  const inspected = expanded === 'speaker' ? speaker : expanded
  return (
    <aside className="dialogue-rail" aria-label={tr('Собеседники')}>
      {scene.participants.map((_, offset) => {
        const index = (speaker + offset) % count
        return (
          <Participant
            key={index}
            person={scene.participants[index]}
            index={index}
            room={room}
            reading={reading}
            lead={offset === 0}
            next={offset === 1 && (room.activity !== undefined || room.next === index)}
            expanded={inspected === index}
            select={() => expand(inspected === index ? undefined : offset ? index : 'speaker')}
          />
        )
      })}
    </aside>
  )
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

function excerptEnd(node: HTMLElement, box: HTMLElement) {
  return Math.max(0, node.offsetTop + node.offsetHeight + 8 - box.clientHeight)
}

function Participant({
  person,
  index,
  lead,
  next,
  room,
  reading,
  expanded,
  select,
}: {
  person: DialogueScene['participants'][number]
  index: number
  lead: boolean
  next: boolean
  room: ReturnType<typeof useDialogue>
  reading: boolean
  expanded: boolean
  select: () => void
}) {
  const activity = room.activity?.speaker === index ? room.activity : undefined
  const active = !!activity
  const trace = activity?.trace ?? room.traces[index]
  const panel = useRef<HTMLDivElement>(null)
  const excerpt = useRef<HTMLParagraphElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    follow.current = true
    if (expanded && panel.current) panel.current.scrollTop = 0
  }, [expanded, trace?.started])
  // Keep the new text in view until the reader scrolls away. Never scroll
  // the conversation or pull the reader back from a participant's profile.
  useLayoutEffect(() => {
    const node = excerpt.current
    const box = panel.current
    if (!active || !expanded || !follow.current || !node || !box) return
    box.scrollTop = excerptEnd(node, box)
  }, [active, expanded, trace?.text])
  function stage() {
    if (activity) return speakingStatus(activity, room.thinking)
    if (!lead) return next ? tr('На очереди') : tr('Слушает')
    if (room.seen.length) return tr('Последняя реплика')
    return room.paused ? tr('Пауза') : tr('На очереди')
  }
  const color = palette[index]
  return (
    <section
      className="dialogue-person"
      data-active={active}
      data-lead={lead}
      data-next={next}
      style={{ '--voice': color } as CSSProperties}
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
        {!reading && lead && <span className="dialogue-role">{person.role}</span>}
        <span className="dialogue-state">
          <span>{stage()}</span> {activity && <Clock trace={trace} />}{' '}
          <span aria-hidden>{expanded ? '⌃' : '⌄'}</span>
        </span>
      </button>
      <div
        id={'trace-' + index}
        className="dialogue-trace"
        hidden={!expanded}
        ref={panel}
        tabIndex={0}
        onScroll={({ currentTarget: box }) => {
          const node = excerpt.current
          if (node) follow.current = Math.abs(box.scrollTop - excerptEnd(node, box)) < 16
        }}
      >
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
            <p className="dialogue-excerpt" ref={excerpt}>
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
