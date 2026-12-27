import type { Step } from './graph'

export type Point3 = [number, number, number]
export type Spline = [Point3, Point3, Point3, Point3]
export type Shoot = { step: Step; stem: Spline; twig?: Spline; leaf: Point3 }
const origin: Point3 = [0, 0, 0]

// Give each subtree a continuous interval of the crown. Inserting a sibling
// therefore never separates a branch from its own descendants.
function crown(steps: Step[]) {
  const children = new Map<string, Step[]>()
  for (const step of steps) {
    if (!step.parent) continue
    const siblings = children.get(step.parent) ?? []
    if (step.fork) siblings.push(step)
    else siblings.unshift(step)
    children.set(step.parent, siblings)
  }
  const spans = new Map<string, number>()
  for (const step of [...steps].reverse()) {
    const count = children.get(step.id)?.reduce((n, child) => n + spans.get(child.id)!, 0)
    spans.set(step.id, count || 1)
  }
  const offset = new Map<string, number>()
  for (const step of steps) {
    let x = offset.get(step.id) ?? 0
    for (const child of children.get(step.id) ?? []) {
      offset.set(child.id, x)
      x += spans.get(child.id)!
    }
  }
  const tips = spans.get(steps[0].id)!
  const spacing = Math.min(2.75, 7 / Math.max(1, tips - 1))
  return {
    children,
    spacing,
    center: (id: string) => ((offset.get(id) ?? 0) + (spans.get(id)! - tips) / 2) * spacing,
  }
}

// World coordinates, Y up. A question on a single growing stem sprouts a
// petiole. At a split, the leaf lies directly on the common junction.
export function growTree(nodes: Map<string, Step>) {
  const steps = [...nodes.values()]
  const shoots = new Map<string, Shoot>()
  if (!steps.length) return shoots
  const { children, spacing, center } = crown(steps)
  const depth = Math.max(...steps.map((s) => s.depth))
  const rise = Math.min(1.18, 7 / Math.max(1, depth))
  for (const step of steps) {
    const { id, lane, depth: d } = step
    const parent = step.parent ? shoots.get(step.parent) : undefined
    const start = parent?.stem[3] ?? origin
    const phase = lane * 2.4
    const y = 1.18 + rise * d
    const drift = Math.min(1, spacing) * Math.sin(y * 1.38 + phase)
    const side = center(id)
    const fraction = d / Math.max(1, depth)
    const reach = 0.57 + 0.65 * Math.sqrt(fraction)
    const tip: Point3 = [
      side * reach + 0.18 * drift,
      y + Math.sin(phase) * Math.min(0.38, 0.33 * rise) - 0.14 * Math.abs(side) * fraction,
      0.24 * Math.sin(y * 1.1 + phase) + Math.sin(phase) * 1.12,
    ]
    const dy = tip[1] - start[1],
      dx = tip[0] - start[0],
      dz = tip[2] - start[2]
    const bend = (p: Point3): Point3 => [p[0] + dx * 0.1, p[1] + dy * 0.38, p[2] + dz * 0.14]
    const entry: Point3 = parent
      ? (start.map((v, i) => v + (v - parent.stem[2][i]) * 0.82) as Point3)
      : bend(start)
    const stem: Spline = [
      start,
      entry,
      [tip[0] - dx * 0.22 + 0.09 * drift, tip[1] - dy * 0.48, tip[2] - dz * 0.19],
      tip,
    ]
    const next = children.get(id)
    let twig: Spline | undefined
    if (next?.length === 1 && !next[0].fork) {
      const angle = d * 2.4 + lane * 1.75 + 0.25
      const length =
        Math.min(1.65, spacing * 0.61) * (1 + 0.16 * Math.sin(d * 1.78)) * (1 - 0.28 * fraction ** 3)
      const u = length * (Math.sign(Math.cos(angle)) * 0.32 + 0.68 * Math.cos(angle)),
        v = length * Math.sin(angle)
      const lift = length * (0.5 + 0.18 * Math.sin(angle * 1.8))
      const [x, h, z] = tip
      twig = [
        tip,
        [x + u * 0.24, h + lift * 0.52, z + v * 0.18],
        [x + u * 0.76, h + lift * 0.38, z + v * 0.76],
        [x + u, h + lift, z + v],
      ]
    }
    shoots.set(id, { step, stem, twig, leaf: twig?.[3] ?? tip })
  }
  return shoots
}
