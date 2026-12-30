import { tr } from '../i18n'
import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import type { Point3, Spline } from '../../../tree/visualizers'
import { gardenSpace, dayLabel, type Plant } from './gardenSpace'
import { seed } from './gardenLayout'
import { windField } from './gardenWind'
import type { WindClock } from './useGardenWind'
import { GardenOrbit, insightLabel, orbitPainter } from './GardenOrbit'
import { orbit } from './treeCamera'

type Camera = ReturnType<typeof orbit>
type Props = {
  wind: WindClock
  days: Map<string, Plant[]>
  aspect: number
  reflected: boolean
  camera: RefObject<Camera | null>
  active: string
  select: (plant: Plant) => void
  open: (plant: Plant) => void
  menu: (event: React.MouseEvent, plant: Plant) => void
}

function attach(svg: SVGSVGElement, scene: ReturnType<typeof gardenSpace>, wind: WindClock) {
  const { lanes, radius, halfWidth, frame } = scene
  const rows = svg.querySelectorAll<SVGGElement>('.day-line')
  const groups = svg.querySelectorAll<SVGGElement>('.space-tree')
  const trees = lanes
    .flatMap((row) => row.trees)
    .map((tree, i) => {
      const g = groups[i]
      return {
        ...tree,
        top: tree.shoots.length ? Math.max(...tree.shoots.map((s) => s.leaf[1])) : 2,
        phase: seed(tree.chat.id + 'wind'),
        g,
        halo: g.querySelector<SVGGElement>('.insight-orbit'),
        soil: g.querySelector('.soil')!,
        stem: g.querySelector('.stem')!,
        sprout: g.querySelector('.sprout')!,
        fruit: g.querySelector('.fruit')!,
        fork: g.querySelector('.fork')!,
        label: g.querySelector('text')!,
        area: g.querySelector('rect')!,
      }
    })
  const visible: ((seconds?: number) => void)[] = []
  const unwatch = wind.watch(svg, (seconds) => {
    for (const paint of visible) paint(seconds)
  })
  const camera = orbit(
    svg,
    8,
    radius,
    [0, 0, 0],
    (project) => {
      visible.length = 0
      const [ox, oy] = project([0, 0, 0])
      const [ux, uy] = project([1, 0, 0])
      const [vx, vy] = project([0, 0, 1])
      const unit = Math.hypot(ux - ox, vx - ox)
      const ring = (r: number) =>
        'm-' + r + ',0a' + r + ',' + r + ' 0 1,0 ' + r * 2 + ',0a' + r + ',' + r + ' 0 1,0 -' + r * 2 + ',0'
      const plane = 'matrix(' + [ux - ox, uy - oy, vx - ox, vy - oy, 0, 0].join(' ') + ')'
      const width = svg.clientWidth,
        height = svg.clientHeight
      const gap = Math.hypot(ux - ox, uy - oy) * 10
      const chars = Math.min(26, Math.floor((Math.abs(ux - ox) * 10 - 16) / 7))
      const compact = unit < 5
      const labels: [number, number][] = []
      lanes.forEach(({ z, label }, i) => {
        const [x, y] = project([-halfWidth, 0, z])
        const row = rows[i]
        row.setAttribute('transform', 'translate(' + x + ' ' + y + ')')
        row.querySelector('path')!.setAttribute('transform', plane)
        const visible =
          label &&
          x > 55 &&
          x < width &&
          y > 13 &&
          y < height &&
          !labels.some(([a, b]) => Math.abs(a - x) < 108 && Math.abs(b - y) < 32)
        row.querySelector('text')!.style.display = visible ? '' : 'none'
        if (visible) labels.push([x, y])
      })
      for (const {
        base,
        chat,
        shoots,
        top,
        phase,
        halo,
        g,
        soil,
        stem,
        sprout,
        fruit,
        fork,
        label,
        area,
      } of trees) {
        const [x, y, depth] = project(base)
        g.setAttribute('transform', 'translate(' + x + ' ' + y + ')')
        const offscreen =
          x < -unit * 6 - 80 || x > width + unit * 6 + 80 || y < -unit * 5 - 35 || y > height + unit * 11
        g.style.setProperty('--distance', String(0.84 + 0.16 * depth))
        if (offscreen) continue
        const r = Math.max(1, Math.min(3, unit * 0.22, 27 / Math.sqrt(shoots.length || 1)))
        const dot = ring(r),
          junction = ring(r * 2.15)
        soil.setAttribute('transform', plane)
        const shine =
          halo &&
          orbitPainter(halo, phase, top, r + 1, (point) => {
            const [x, y] = project(point)
            return [x - ox, y - oy]
          })
        const paint = (seconds?: number) => {
          shine?.(seconds)
          const bend = windField(top, phase, seconds)
          const local = (p: Point3) => {
            const [x, y] = project(bend(p))
            return (x - ox).toFixed(2) + ',' + (y - oy).toFixed(2)
          }
          const curve = (c: Spline) =>
            'M' + local(c[0]) + 'C' + local(c[1]) + ' ' + local(c[2]) + ' ' + local(c[3])
          let stems = '',
            twigs = '',
            dots = '',
            rings = ''
          for (const shoot of shoots) {
            stems += curve(shoot.stem)
            if (shoot.twig) twigs += curve(shoot.twig)
            const point = 'M' + local(shoot.leaf)
            if (shoot.empty) rings += point + dot
            else dots += point + dot
            if (shoot.fork) rings += point + junction
          }
          stem.setAttribute('d', stems)
          sprout.setAttribute('d', twigs)
          fruit.setAttribute('d', dots)
          fork.setAttribute('d', rings)
        }
        if (unit * top > 18) {
          paint(wind.time)
          visible.push(paint)
        } else paint()
        const w = Math.min(180, Math.max(12, gap * 0.86))
        const h = Math.max(10, unit * top * 0.88)
        area.setAttribute('x', String(-w / 2))
        area.setAttribute('y', String(-h))
        area.setAttribute('width', String(w))
        area.setAttribute('height', String(h + Math.min(22, unit * 1.5)))
        label.setAttribute('y', String(14 + Math.hypot(uy - oy, vy - oy) * 1.4))
        label.textContent =
          compact || chars < 5
            ? ''
            : chat.label.length > chars
              ? chat.label.slice(0, chars - 1) + '…'
              : chat.label
      }
    },
    undefined,
    frame,
  )
  return { camera, unwatch }
}

export default function GardenScene({
  wind,
  days,
  aspect,
  reflected,
  camera,
  active,
  select,
  open,
  menu,
}: Props) {
  const svg = useRef<SVGSVGElement>(null)
  const down = useRef<{ x: number; y: number } | null>(null)
  const scene = useMemo(() => gardenSpace(days, aspect, reflected), [days, aspect, reflected])
  useLayoutEffect(() => {
    const { camera: view, unwatch } = attach(svg.current!, scene, wind)
    camera.current = view
    return () => {
      unwatch()
      view.dispose()
      camera.current = null
    }
  }, [scene, camera, wind])
  return (
    <svg
      ref={svg}
      className="garden-space"
      aria-label={tr('Трёхмерный сад по дням')}
      onPointerDown={(e) => {
        down.current = e.isPrimary ? { x: e.clientX, y: e.clientY } : null
      }}
      onPointerMove={(e) => {
        const p = down.current
        if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 4) down.current = null
      }}
      onPointerCancel={() => {
        down.current = null
      }}
    >
      {scene.lanes.map(({ z, label, year }, i) => (
        <g key={z} className="day-line" aria-hidden="true">
          <path d={'M0 0H' + scene.halfWidth * 2 + (i ? 'M0 0V' + scene.pitch : '')} />
          <circle r={label ? 3 : 1.5} />
          <text x="-9" y="-2" textAnchor="end">
            {label}
            <tspan x="-9" dy="14">
              {year}
            </tspan>
          </text>
        </g>
      ))}
      {scene.lanes
        .flatMap((row) => row.trees)
        .map((plant) => {
          const { chat, base } = plant
          return (
            <g
              key={chat.id}
              role="button"
              tabIndex={0}
              className="space-tree"
              aria-haspopup="menu"
              onContextMenu={(e) => {
                if (down.current || e.button !== 2) menu(e, plant)
              }}
              data-insight={!!chat.insights || undefined}
              aria-label={chat.label + insightLabel(chat.insights)}
              aria-pressed={active === chat.id}
              onFocus={(e) => {
                if (e.currentTarget.matches(':focus-visible')) camera.current?.reveal(base)
              }}
              onClick={(e) => {
                if (!e.detail || down.current) select(plant)
              }}
              onDoubleClick={() => {
                if (down.current) open(plant)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  select(plant)
                }
              }}
            >
              <title>
                {chat.label} · {chat.estimatedDate ? '≈ ' : ''}
                {dayLabel(chat)}
                {' ' + tr('· вопросов') + ' '}
                {chat.questions}
                {insightLabel(chat.insights)}
              </title>
              <rect fill="transparent" />
              <path
                className="soil"
                d="M-1.4 0a1.4 1.4 0 1 0 2.8 0a1.4 1.4 0 1 0 -2.8 0M-.8 0a.8.8 0 1 0 1.6 0a.8.8 0 1 0 -1.6 0"
              />
              <path className="stem" />
              <path className="sprout" />
              <path className="fruit" />
              <path className="fork" />
              {!!chat.insights && <GardenOrbit />}
              <text textAnchor="middle" />
            </g>
          )
        })}
    </svg>
  )
}
