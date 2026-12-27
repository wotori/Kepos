import type { Step } from './graph'

export type Point3 = [number, number, number]
export type Spline = [Point3, Point3, Point3, Point3]
export type TreeLayout = 'lines' | 'crown'
export type Shoot = { step: Step; stem: Spline; twig?: Spline; leaf: Point3; petioles: Spline[] }

// Sample the actual cubic, including the bend at the start of a fork. A
// thought belongs to the interval ending at its own question. Adding one
// never changes the branch topology or moves an existing question.
function unfold(step: Step, stem: Spline, reach: number): Spline[] {
  if (step.empty || !step.ideas?.length) return []
  const count = step.ideas.length
  const [a, b, c, d] = stem
  const rise = d[1] - a[1]
  return step.ideas.map((_, index): Spline => {
    const t = 0.13 + (0.74 * (index + 0.5)) / count
    const u = 1 - t
    const sample = (k: number) => u ** 3 * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t ** 3 * d[k]
    const root: Point3 = [sample(0), sample(1), sample(2)]
    const phase = step.depth * 2.4 + step.lane * 1.7 + index * 1.3
    const sign = (step.depth + step.lane + index) % 2 === 0 ? 1 : -1
    const length = reach * (0.87 + 0.13 * Math.cos(phase))
    const dx = sign * length
    const dz = length * 0.56 * Math.sin(phase + 0.6)
    const lift = Math.min(rise * 0.18, length * 0.48)
    const [x, y, z] = root
    return [
      root,
      [x + dx * 0.38, y + lift * 0.08, z + dz * 0.33],
      [x + dx * 0.81, y + lift * 0.34, z + dz * 0.78],
      [x + dx, y + lift, z + dz],
    ]
  })
}

// The graph assigns a lane only on explicit forks. Spread the primary forks
// across both sides of the trunk, keeping nested lanes with their parent.
function columns(steps: Step[], nodes: Map<string, Step>) {
  const offsets = new Map<number, number>([[0, 0]])
  let left = 0,
    right = 0
  const forks = steps.filter((s) => s.fork).sort((a, b) => a.lane - b.lane)
  for (const step of forks) {
    const parent = offsets.get(nodes.get(step.parent!)!.lane)!
    const positive = parent === 0 ? right <= left : parent > 0
    offsets.set(step.lane, positive ? ++right : --left)
  }
  return { offsets, spacing: Math.min(2.1, 4 / Math.max(1, right, -left)) }
}

// Each saved question is a point on its branch, never a separate twig.
// Use the same tangent on both sides of a point for a continuous curve.
export function growTree(nodes: Map<string, Step>) {
  const steps = [...nodes.values()]
  const shoots = new Map<string, Shoot>()
  if (!steps.length) return shoots
  const { offsets, spacing } = columns(steps, nodes)
  const levels = 1 + Math.max(...steps.map((s) => s.depth))
  const rise = Math.min(1.18, 8 / levels)
  const reach = Math.min(spacing * 0.42, 0.8 * Math.sqrt(rise), 0.28 * levels * rise)
  const sway = Math.min(0.44, spacing * 0.2)
  function point(lane: number, y: number, tangent: number): Point3 {
    const side = offsets.get(lane)!
    const phase = side * 1.4
    const x = y * 1.18 + phase
    const z = y * 0.93 + phase
    return [
      side * spacing + sway * (Math.sin(x) + tangent * 1.18 * Math.cos(x)),
      y + tangent,
      sway * (Math.sin(z) + tangent * 0.93 * Math.cos(z) + 1.2 * Math.sin(phase)),
    ]
  }
  for (const step of steps) {
    const { id, lane, depth, parent } = step
    const start: Point3 = parent ? shoots.get(parent)!.leaf : [0, 0, 0]
    const y = rise * (depth + 1)
    const leaf = point(lane, y, 0)
    const entry = step.fork
      ? ([start[0] + (leaf[0] - start[0]) * 0.52, start[1] + rise * 0.18, start[2]] as Point3)
      : point(lane, start[1], rise / 3)
    const stem: Spline = [start, entry, point(lane, y, -rise / 3), leaf]
    shoots.set(id, { step, stem, leaf, petioles: unfold(step, stem, reach) })
  }
  return shoots
}
