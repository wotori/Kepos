import { tr } from '../i18n'
import { useId } from 'react'
import type { Point3 } from '../../../tree/visualizers'

export function GardenOrbit() {
  const glow = useId()
  return (
    <g className="insight-orbit" aria-hidden="true">
      <circle className="insight-track" r="1" />
      <g className="insight-dot">
        <radialGradient id={glow}>
          <stop stopColor="var(--insight)" stopOpacity=".85" />
          <stop offset=".4" stopColor="var(--insight)" stopOpacity=".25" />
          <stop offset="1" stopColor="var(--insight)" stopOpacity="0" />
        </radialGradient>
        <circle r="4.5" fill={`url(#${glow})`} />
        <circle r="1" />
      </g>
    </g>
  )
}

// Both gardens project vectors relative to the foot of the tree. Project the
// center and axes just once per camera pose. Only the point moves on wind ticks.
export function orbitPainter(
  node: SVGGElement,
  phase: number,
  height: number,
  size: number,
  project: (p: Point3) => [number, number],
) {
  const [x, y] = project([0, height * 0.58, 0])
  const [a, b] = project([height * 0.56, height * 0.16, 0])
  const [c, d] = project([0, 0, height * 0.56])
  node
    .querySelector('.insight-track')!
    .setAttribute('transform', 'matrix(' + [a, b, c, d, x, y].join(' ') + ')')
  const dot = node.querySelector('.insight-dot')!
  return (seconds = 0) => {
    const angle = 2 * Math.PI * (phase + seconds / 9)
    const u = Math.cos(angle)
    const v = Math.sin(angle)
    dot.setAttribute(
      'transform',
      `translate(${x + a * u + c * v} ${y + b * u + d * v}) scale(${size * (1 + 0.18 * v)})`,
    )
  }
}

export function insightLabel(count?: number) {
  return count ? ' ' + tr('· Инсайтов') + ' ' + count : ''
}
