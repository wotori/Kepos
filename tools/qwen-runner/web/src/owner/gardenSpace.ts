import type { Point3, Spline } from '../../../tree/visualizers'
import type { Summary } from '../api/owner'
import { gardenCrown, seed } from './gardenLayout'

export type Plant = { chat: Summary; branch: string }
const shortDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' })
const dateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })

export function dayLabel(chat: Summary) {
  const ms = chat.createdAt
  return ms !== undefined && Number.isFinite(new Date(ms).getTime()) ? dateFormat.format(ms) : 'Без даты'
}

export function calendar(plants: Plant[]) {
  // Local calendar days, including daylight saving changes. Undated trees go last.
  const days = new Map<string, Plant[]>()
  for (const plant of [...plants].sort(
    (a, b) => (b.chat.createdAt ?? -Infinity) - (a.chat.createdAt ?? -Infinity),
  )) {
    const key = dayLabel(plant.chat)
    if (!days.has(key)) days.set(key, [])
    days.get(key)!.push(plant)
  }
  return days
}

function crown(chat: Summary, reflected: boolean) {
  const result = gardenCrown(chat, reflected)
  if (!result) return []
  const { nodes, shape } = result
  const forks = new Set([...nodes.values()].filter((n) => n.fork).map((n) => n.parent))
  const height = Math.min(8, 1.4 + 1.58 * Math.log2(nodes.size + 1))
  const leaves = [...shape.values()].map((s) => s.leaf)
  const sy = height / Math.max(...leaves.map((p) => p[1]))
  const sx = Math.min(sy * 1.35, 4.2 / Math.max(1, ...leaves.map(([x, , z]) => Math.hypot(x, z))))
  const angle = (seed(chat.id + 'angle') - 0.5) * 1.45
  const c = Math.cos(angle),
    s = Math.sin(angle)
  const point = ([x, y, z]: Point3): Point3 => [(x * c - z * s) * sx, y * sy, (x * s + z * c) * sx]
  const curve = (line: Spline) => line.map(point) as Spline
  return [...shape].map(([id, g]) => ({
    stem: curve(g.stem),
    twig: g.twig && curve(g.twig),
    leaf: point(g.leaf),
    fork: forks.has(id),
    empty: nodes.get(id)!.empty,
  }))
}

// The front of the garden is +Z. Days are adjacent even across gaps in history.
export function gardenSpace(days: Map<string, Plant[]>, aspect: number, reflected = false) {
  const count = [...days.values()].reduce((n, rows) => n + rows.length, 0)
  const capacity = Math.max(1, Math.ceil(Math.sqrt(count * aspect)))
  const rows: { day: string; group: Plant[]; first: boolean }[] = []
  for (const [day, group] of days) {
    const length = Math.ceil(group.length / Math.ceil(group.length / capacity))
    for (let i = 0; i < group.length; i += length)
      rows.push({ day, group: group.slice(i, i + length), first: i === 0 })
  }
  const halfWidth = Math.max(1, ...rows.map((row) => row.group.length)) * 5
  const pitch = aspect < 1 ? 19 : 16
  const depth = (rows.length - 1) * pitch
  const lanes = rows.map(({ day, first, group }, i) => {
    const z = depth / 2 - i * pitch
    const ms = group[0].chat.createdAt
    const date = ms !== undefined && Number.isFinite(new Date(ms).getTime()) ? new Date(ms) : undefined
    return {
      label: first ? (date ? shortDate.format(date) : day) : '',
      year: first && date ? date.getFullYear() : undefined,
      z,
      trees: group.map(({ chat, branch }, j) => ({
        chat,
        branch,
        shoots: crown(chat, reflected),
        base: [(j - (group.length - 1) / 2) * 10, 0, z] as Point3,
      })),
    }
  })
  const yaw = aspect < 1 ? -0.1 : -0.24,
    tilt = 0.59
  const width = halfWidth * 2 * Math.cos(yaw) - depth * Math.sin(yaw)
  const height = 8 * Math.cos(tilt) + (depth * Math.cos(yaw) - halfWidth * 2 * Math.sin(yaw)) * Math.sin(tilt)
  const frame = {
    yaw,
    tilt,
    fit: (w: number, h: number) => Math.max(0.05, Math.min(39, (w - 122) / width, (h - 82) / height)),
  }
  return { lanes, pitch, halfWidth, radius: Math.hypot(halfWidth, depth / 2), frame }
}
