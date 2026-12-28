import { memo, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react'
import type { GraphData, Summary } from '../../api/owner'
import type { WindClock } from '../useGardenWind'
import { hitRegions, placement, specimen } from './geometry'

type Props = {
  chat: Summary
  slot: number
  count: number
  reflected: boolean
  graph?: GraphData
  wind: WindClock
  selected?: string
  mode: 'near' | 'far' | 'focus' | 'hidden'
  highlight: (id: string) => void
  approach: (id: string) => void
  read: (id: string) => void
}

export const WalkTree = memo(function WalkTree({
  chat,
  slot,
  count,
  mode,
  reflected,
  graph,
  selected,
  wind,
  highlight,
  approach,
  read,
}: Props) {
  const tree = useMemo(() => specimen(chat, reflected, graph), [chat, reflected, graph])
  const base = useMemo(() => tree?.draw(), [tree])
  const svg = useRef<SVGSVGElement>(null)
  const focus = mode === 'focus'
  const { x, y, h, width, layer, alpha } = placement(slot, chat, count)
  useLayoutEffect(() => {
    const node = svg.current
    if (!node || !tree || !base || mode === 'hidden') return
    const stem = node.querySelector('.walk-stem')!
    const twig = node.querySelector('.walk-twig')!
    const tips = node.querySelectorAll<SVGGElement>('.walk-tip')
    const paint = (time?: number) => {
      const shape = time === undefined ? base : tree.draw(time)
      stem.setAttribute('d', shape.stems)
      twig.setAttribute('d', shape.twigs)
      shape.points.forEach(({ x, y }, i) =>
        tips[i].setAttribute('transform', 'translate(' + x + ' ' + y + ')'),
      )
    }
    // Stop sway while reading. Leaf hit targets stay anchored to the ink.
    paint()
    if (!focus && layer >= 4 && (layer === 6 || chat.questions < 90)) return wind.watch(node, paint)
  }, [tree, base, wind, mode, focus, layer])
  useLayoutEffect(() => {
    const node = svg.current
    if (!focus || !node || !tree || !graph) return
    const targets = node.parentElement!.querySelectorAll<HTMLButtonElement>('.walk-leaf')
    const points = tree.leaves.filter((p) => p.turn)
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      hitRegions(points, width, height).forEach((clip, i) => (targets[i].style.clipPath = clip))
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [tree, focus, graph])
  const active = tree?.leaves.find((p) => p.id === selected)
  const size = Math.min(1, Math.sqrt(40 / Math.max(1, chat.questions)))
  const style = {
    '--x': x + '%',
    '--y': y + '%',
    '--h': h,
    '--width': width,
    '--alpha': alpha,
    '--distance': Math.abs(slot),
    '--side': Math.sign(slot),
    '--dot': size * (focus ? 7.2 : Math.max(2.7, 6 * Math.sqrt(h))),
    zIndex: focus ? 10 : layer,
  } as CSSProperties
  return (
    <div
      className="walk-plant"
      style={style}
      data-mode={mode}
      data-gold={!!active?.turn?.insights || undefined}
      data-main={slot === 0 || undefined}
    >
      <div className="walk-ground" aria-hidden="true">
        <i />
      </div>
      {tree && base ? (
        <svg
          ref={svg}
          className="walk-wood"
          aria-hidden="true"
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
        >
          <path className="walk-stem" d={base.stems} />
          <path className="walk-twig" d={base.twigs} />
          {active && <path className="walk-trace" key={active.id} pathLength={1} d={tree.trace(active.id)} />}
          {tree.leaves.map((leaf) => (
            <g
              key={leaf.id}
              className="walk-tip"
              transform={'translate(' + leaf.x + ' ' + leaf.y + ')'}
              data-selected={active?.id === leaf.id || undefined}
              data-gold={!!leaf.turn?.insights || undefined}
            >
              {leaf.empty ? (
                <circle r="10" className="walk-bud" />
              ) : (
                <>
                  <circle r=".2" opacity=".10" />
                  <circle r=".2" opacity=".24" />
                  <circle r=".2" />
                </>
              )}
            </g>
          ))}
        </svg>
      ) : (
        <span className="walk-unknown" aria-hidden="true">
          ◇
        </span>
      )}
      {!!chat.insights && !focus && (
        <div className="walk-aureole" aria-hidden="true">
          <i />
        </div>
      )}
      {!focus && mode !== 'hidden' && (
        <button
          type="button"
          className="walk-tree"
          data-chat={chat.id}
          aria-label={chat.label}
          onPointerEnter={(e) => {
            if (e.pointerType === 'mouse') highlight(chat.id)
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === 'mouse') highlight('')
          }}
          onFocus={(e) => {
            if (e.currentTarget.matches(':focus-visible')) highlight(chat.id)
          }}
          onBlur={() => highlight('')}
          onClick={() => approach(chat.id)}
        />
      )}
      {focus &&
        graph &&
        tree?.leaves.map(
          ({ turn, x, y }) =>
            turn && (
              <button
                key={turn.id}
                type="button"
                className="walk-leaf"
                data-turn={turn.id}
                style={{ left: x / 10 + '%', top: y / 10 + '%' }}
                aria-pressed={turn.id === selected}
                aria-label={turn.question}
                onPointerEnter={(e) => {
                  if (e.pointerType === 'mouse') read(turn.id)
                }}
                onFocus={() => read(turn.id)}
                onClick={() => read(turn.id)}
              />
            ),
        )}
      {active && (
        <div
          className="walk-ripple"
          aria-hidden="true"
          style={{ left: active.x / 10 + '%', top: active.y / 10 + '%' }}
        />
      )}
    </div>
  )
})
