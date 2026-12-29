import { tr } from '../../i18n'
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { GraphData, OwnerApi, Target } from '../../api/owner'
import { describe } from '../../api/transport'
import { dayLabel, type Plant } from '../gardenSpace'
import { useWindClock } from '../useGardenWind'
import { Horizon } from './Horizon'
import { nearby, wrapIndex } from './geometry'
import { WalkTree } from './WalkTree'
import { WalkReader } from './WalkReader'
import './walk.css'

type Props = {
  plants: Plant[]
  initial: Target
  reflected: boolean
  api: OwnerApi
  busy: boolean
  current: Target
  breeze: boolean
  close: () => void
  visit: (target: Target, turn?: string) => void
}
const digits = (n: number) => String(n).padStart(2, '0')

function Arrow({ right = false }: { right?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="21"
      height="21"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={right ? 'M3 12h18m-7-7 7 7-7 7' : 'M21 12H3m7-7-7 7 7 7'} />
    </svg>
  )
}

export default function GardenWalk({
  plants,
  initial,
  api,
  reflected,
  busy,
  current,
  breeze,
  close,
  visit,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const [center, move] = useState(initial.id)
  const [hover, highlight] = useState('')
  const [focused, focus] = useState('')
  const [leaf, read] = useState('')
  const [graph, load] = useState<GraphData>()
  const [error, fail] = useState('')
  const [full, fullscreen] = useState(false)
  const [paused, pause] = useState(false)
  const [motion, allowMotion] = useState(() => !matchMedia('(prefers-reduced-motion: reduce)').matches)
  const moving = motion && !paused
  const request = useRef(0)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const swiped = useRef(false)
  const lastWheel = useRef(-Infinity)
  const wind = useWindClock(moving && breeze && !focused)
  const index = Math.max(
    0,
    plants.findIndex((p) => p.chat.id === center),
  )
  const selected = plants[index]
  const currentTree = selected.chat
  const zoomed = focused === currentTree.id
  const under = zoomed ? currentTree : (plants.find((p) => p.chat.id === hover)?.chat ?? currentTree)
  const turns = zoomed ? (graph?.turns ?? []) : []
  const pos = Math.max(
    0,
    turns.findIndex((t) => t.id === leaf),
  )
  const turn = turns[pos]
  const blocked = busy && current.id !== currentTree.id

  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    stage.current!.focus()
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => allowMotion(!media.matches)
    media.addEventListener('change', update)
    const changed = () => fullscreen(document.fullscreenElement === stage.current)
    document.addEventListener('fullscreenchange', changed)
    return () => {
      request.current++
      media.removeEventListener('change', update)
      document.removeEventListener('fullscreenchange', changed)
      node.close()
    }
  }, [])
  const approach = useCallback(
    (id: string) => {
      const seq = ++request.current
      move(id)
      highlight('')
      focus(id)
      read('')
      load(undefined)
      fail('')
      stage.current?.focus({ preventScroll: true })
      // Never prefetch messages on pointer movement. The detailed projection
      // provides the exact question, branch and excerpt together in one read.
      api.call('/graph', { id, withThoughts: true }).then(
        (data) => {
          if (seq !== request.current) return
          const branch = initial.id === id ? initial.branch : plants.find((p) => p.chat.id === id)?.branch
          const start = data.turns.find((t) => t.branch === branch) ?? data.turns[0]
          load(data)
          if (start) read(start.id)
          else fail(tr('В этой беседе пока нет вопросов.'))
        },
        (reason) => {
          if (seq === request.current) fail(describe(reason))
        },
      )
    },
    [api, plants, initial.id, initial.branch],
  )

  function back() {
    if (!zoomed) {
      close()
      return
    }
    request.current++
    focus('')
    load(undefined)
    read('')
    fail('')
    stage.current?.focus({ preventScroll: true })
  }
  function step(delta: number) {
    if (zoomed) {
      if (turns.length) read(turns[wrapIndex(pos + delta, turns.length)].id)
    } else {
      highlight('')
      move(plants[wrapIndex(index + delta, plants.length)].chat.id)
    }
  }
  function open() {
    if (turn && !blocked) visit({ id: currentTree.id, branch: turn.branch }, turn.id)
  }
  function toggleFull() {
    const node = stage.current!
    const action =
      document.fullscreenElement === node ? document.exitFullscreen() : node.requestFullscreen?.()
    action?.catch(() => fullscreen(false))
  }
  function key(e: KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      back()
    } else if (e.target instanceof HTMLInputElement) return
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      step(e.key === 'ArrowRight' ? 1 : -1)
      stage.current?.focus({ preventScroll: true })
    } else if (e.code === 'KeyF' && document.fullscreenEnabled) {
      e.preventDefault()
      toggleFull()
    } else if (e.key === 'Enter' && e.target === stage.current) {
      if (zoomed) open()
      else approach(under.id)
    }
  }
  const count = zoomed ? turns.length : plants.length
  const ordinal = zoomed ? pos : index
  const branch = graph?.branches.find((b) => b.id === turn?.branch)
  const label = zoomed ? tr('лист') : tr('дерево')
  return createPortal(
    <dialog
      className="garden-walk"
      ref={dialog}
      aria-label={tr('Прогулка по саду')}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        back()
      }}
    >
      <div
        className="walk-stage"
        ref={stage}
        tabIndex={-1}
        data-focus-tree={zoomed || undefined}
        data-still={!moving || undefined}
        onPointerMove={(e) => {
          if (!moving || zoomed || e.pointerType !== 'mouse') return
          const sky = e.currentTarget.querySelector<HTMLElement>('.walk-horizon')!
          sky.style.transform =
            'translate3d(' +
            (0.5 - e.clientX / window.innerWidth) * 21 +
            'px,' +
            (0.5 - e.clientY / window.innerHeight) * 10 +
            'px,0)'
        }}
        onKeyDown={key}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey || zoomed || e.timeStamp - lastWheel.current < 480) return
          const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
          if (Math.abs(delta) < (e.deltaMode ? 1 : 6)) return
          lastWheel.current = e.timeStamp
          step(Math.sign(delta))
        }}
        onPointerDown={(e) => {
          swiped.current = false
          const ignore = (e.target as Element).closest('input,.walk-passage')
          drag.current = !ignore && e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY } : null
        }}
        onClickCapture={(e) => {
          if (swiped.current && e.detail) {
            e.stopPropagation()
            e.preventDefault()
          }
        }}
        onPointerCancel={() => (drag.current = null)}
        onPointerUp={(e) => {
          const start = drag.current
          drag.current = null
          if (!start || !e.isPrimary) return
          const dx = e.clientX - start.x,
            dy = e.clientY - start.y
          if (Math.abs(dx) > Math.max(40, 1.4 * Math.abs(dy))) {
            step(dx < 0 ? 1 : -1)
            swiped.current = true
          }
        }}
      >
        <Horizon />
        <div className="walk-forest">
          {nearby(index, plants.length).map(({ index: i, slot }) => {
            const chat = plants[i].chat
            const main = chat.id === currentTree.id
            const mode = zoomed ? (main ? 'focus' : 'hidden') : under.id === chat.id ? 'near' : 'far'
            return (
              <WalkTree
                key={chat.id}
                chat={chat}
                slot={slot}
                count={plants.length}
                wind={wind}
                reflected={reflected}
                mode={mode}
                graph={main && zoomed ? graph : undefined}
                selected={main && zoomed ? turn?.id : undefined}
                highlight={highlight}
                approach={approach}
                read={read}
              />
            )
          })}
        </div>
        <div className="walk-bar">
          <button className="walk-back" onClick={back}>
            <Arrow />
            {zoomed ? tr('К деревьям') : tr('В сад')}
          </button>
          <span className="walk-wordmark">Kepos</span>
          <div className="walk-switches">
            {motion && (
              <button
                className="walk-full"
                title={paused ? tr('Продолжить движение') : tr('Остановить движение и показать текст сразу')}
                aria-label={paused ? tr('Продолжить движение') : tr('Остановить движение')}
                onClick={() => pause(!paused)}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  aria-hidden="true"
                >
                  <path d={paused ? 'M5 3l11 7-11 7Z' : 'M7 3v14m6-14v14'} />
                </svg>
              </button>
            )}
            {document.fullscreenEnabled && (
              <button
                className="walk-full"
                title="F"
                aria-label={full ? tr('Выйти из полноэкранного режима') : tr('На весь экран')}
                onClick={toggleFull}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  aria-hidden="true"
                >
                  <path
                    d={full ? 'M2 7h5V2m6 0v5h5m0 6h-5v5M7 18v-5H2' : 'M2 7V2h5m6 0h5v5m0 6v5h-5m-6 0H2v-5'}
                  />
                </svg>
              </button>
            )}
          </div>
        </div>
        {zoomed && (
          <div className="walk-story">
            {turn ? (
              <WalkReader
                key={turn.id}
                turn={turn}
                branch={branch?.title ?? tr('Основная линия')}
                motion={moving}
                blocked={blocked}
                open={open}
              />
            ) : error ? (
              <div role="alert">
                {error}
                <button onClick={() => approach(currentTree.id)}>{tr('Повторить')}</button>
              </div>
            ) : (
              <span role="status">{tr('Приближаемся…')}</span>
            )}
          </div>
        )}
        <div className="walk-caption">
          {count > 1 && (
            <button
              className="walk-arrow"
              aria-label={zoomed ? tr('Предыдущий лист') : tr('Предыдущее дерево')}
              onClick={() => step(-1)}
            >
              <Arrow />
            </button>
          )}
          <div className="walk-label">
            <div className="walk-eyebrow">
              {zoomed
                ? count
                  ? tr('Лист') + ' ' + digits(pos + 1) + ' / ' + digits(count)
                  : ''
                : (under.estimatedDate ? '≈ ' : '') +
                  dayLabel(under) +
                  '  ' +
                  tr('·  Вопросов') +
                  ' ' +
                  under.questions}
            </div>
            {zoomed ? (
              <div className="walk-name">{currentTree.label}</div>
            ) : (
              <button type="button" className="walk-name" onClick={() => approach(under.id)}>
                {under.label}
              </button>
            )}
          </div>
          {count > 1 && (
            <button
              className="walk-arrow"
              aria-label={zoomed ? tr('Следующий лист') : tr('Следующее дерево')}
              onClick={() => step(1)}
            >
              <Arrow right />
            </button>
          )}
        </div>
        <div className="walk-footer">
          <span>{count ? digits(ordinal + 1) + ' / ' + digits(count) : '···'}</span>
          {count > 1 && (
            <input
              className="walk-track"
              type="range"
              min={0}
              max={count - 1}
              value={ordinal}
              aria-label={tr('Выбрать') + ' ' + label}
              onChange={(e) => step(Number(e.target.value) - ordinal)}
            />
          )}
          <span className="walk-hint">
            {zoomed ? tr('Наведите на лист') : tr('Выберите дерево')}
            {count > 1 ? '   ·   ←  →' : ''}
          </span>
        </div>
      </div>
    </dialog>,
    document.body,
  )
}
