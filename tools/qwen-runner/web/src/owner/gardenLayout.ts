import { windField } from './gardenWind'
import { growTopics } from '../../../tree/scene'
import { topology, type TreeNode } from '../../../tree/topology'
import { growCrown } from '../../../tree/crown'
import type { Point3, Spline } from '../../../tree/visualizers'
import type { Summary } from '../api/owner'

// Reconstruct only the shape. The folder used for navigation can differ from
// the actual parent when the selected quote was inherited from another branch.
export function gardenTopology(chat: Summary) {
  const turns: { id: string; branch: string }[] = []
  const add = (branch: string, count: number) => {
    for (let i = 1; i <= count; i++) turns.push({ id: branch + '/' + i, branch })
  }
  add('root', chat.questions - chat.branches.reduce((n, b) => n + b.questions, 0))
  const lengths = new Map([['root', turns.length]])
  for (const b of chat.branches) {
    // A damaged fork in a legacy file must not prevent opening other trees.
    if (!Number.isInteger(b.forkAt) || b.forkAt < 1 || b.forkAt > (lengths.get(b.parent) ?? 0)) return
    lengths.set(b.id, b.questions)
  }
  const branches = chat.branches.map(({ id, questions, parent, forkAt }) => {
    add(id, questions)
    return { id, at: parent + '/' + forkAt }
  })
  return topology({ turns, branches }).nodes
}

// Rebuild only topic lengths, never private topic titles or question text.
export function gardenCrown(chat: Summary, reflected: boolean) {
  if (reflected && chat.topicSizes?.length) {
    const sizes = [...chat.topicSizes]
    const remaining = chat.questions - sizes.reduce((a, b) => a + b, 0)
    if (remaining > 0) sizes.push(remaining)
    const nodes = new Map<string, TreeNode>()
    sizes.forEach((size, lane) => {
      const branch = String(lane)
      for (let depth = 0; depth < size; depth++) {
        const id = branch + '/' + depth
        nodes.set(id, {
          id,
          branch,
          depth,
          lane,
          parent: depth ? branch + '/' + (depth - 1) : undefined,
          empty: false,
          fork: false,
          ideaCount: 0,
        })
      }
    })
    return { nodes, shape: growTopics(nodes, growCrown) }
  }
  const nodes = gardenTopology(chat)
  if (nodes?.size) return { nodes, shape: growCrown(nodes) }
}

export function seed(id: string) {
  let n = 0
  for (const c of id) n = (Math.imul(n, 31) + c.charCodeAt(0)) | 0
  return (n >>> 0) / 4294967296
}

function circle(r: number) {
  return `m-${r},0a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 -${2 * r},0`
}

// Project the same crown as the map, with a stable viewing angle for each chat.
export function crownRenderer(chat: Summary, reflected = false) {
  const crown = gardenCrown(chat, reflected)
  if (!crown) return
  const { nodes, shape } = crown
  const angle = seed(chat.id) * 2 - 1
  const horizontal = ([x, y, z]: Point3) => x + angle * (z * 0.55 + y * 0.11)
  const tips = [...shape.values()].map((g) => g.leaf)
  const height = Math.min(152, 34 + 26 * Math.log2(nodes.size + 1))
  const top = Math.max(1, ...tips.map((p) => p[1]))
  const dy = height / top
  const dx = Math.min(dy * 1.4, 91 / Math.max(1, ...tips.map((p) => Math.abs(horizontal(p)))))
  const r = nodes.size < 12 ? 2.7 : nodes.size < 42 ? 2 : 1.25
  const dot = circle(r)
  const ring = circle(r * 2)
  const forks = new Set([...nodes.values()].filter((n) => n.fork).map((n) => n.parent))
  const phase = seed(chat.id + 'wind')
  function draw(seconds?: number) {
    const bend = windField(top, phase, seconds)
    const xy = (point: Point3) => {
      const p = bend(point)
      return (horizontal(p) * dx).toFixed(2) + ',' + (-p[1] * dy).toFixed(2)
    }
    const curve = (s: Spline) => 'M' + xy(s[0]) + 'C' + xy(s[1]) + ' ' + xy(s[2]) + ' ' + xy(s[3])
    let stems = '',
      twigs = '',
      dots = '',
      buds = '',
      junctions = ''
    for (const [id, g] of shape) {
      stems += curve(g.stem)
      if (g.twig) twigs += curve(g.twig)
      const tip = 'M' + xy(g.leaf) + dot
      if (forks.has(id)) junctions += 'M' + xy(g.leaf) + ring
      if (nodes.get(id)!.empty) buds += tip
      else dots += tip
    }
    return { stems, twigs, dots, buds, junctions }
  }
  draw.height = height
  return draw
}

export function silhouette(chat: Summary, reflected = false) {
  return crownRenderer(chat, reflected)?.()
}

export function arrangement(count: number, width: number, height: number, zoom: number | 'fit') {
  const ideal = Math.max(1, Math.ceil(Math.sqrt((count * width) / Math.max(1, height))))
  const scale = zoom === 'fit' ? 1 : 1.4 ** zoom
  const base = Math.max(width < 600 ? 142 : 172, Math.min(335, width / ideal))
  const unit = base * scale
  const capacity = zoom === 'fit' ? ideal : Math.floor(width / unit + 0.001)
  const columns = Math.max(1, Math.min(count, capacity))
  const rows = Math.ceil(count / columns)
  const spacing = Math.min(zoom === 'fit' ? 370 : unit * 1.1, width / (columns + 0.24))
  const available = Math.max(0, height - 1) / Math.max(1, rows)
  const rise =
    zoom === 'fit'
      ? Math.min(available, spacing + 42)
      : Math.min(spacing + 42, Math.max(unit * 0.85, Math.min(unit * 1.08, available)))
  return { columns, rows, spacing, rise }
}
