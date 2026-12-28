import { growCrown } from '../../../../tree/crown'
import { growTopics, topicLanes } from '../../../../tree/scene'
import { topology } from '../../../../tree/topology'
import type { Point3, Spline } from '../../../../tree/visualizers'
import type { GraphData, Summary } from '../../api/owner'
import { gardenCrown, seed } from '../gardenLayout'
import { windField } from '../gardenWind'

// Only the selected tree needs real question IDs. The other silhouettes are
// built entirely from the already-loaded conversation summaries.
function detailed(graph: GraphData, reflected: boolean) {
  const { nodes } = topology(graph)
  if (reflected && graph.topics?.length) {
    const { lanes } = topicLanes(graph.turns, graph.topics)
    const byTopic = new Map(lanes.map((place) => [place.id, { ...nodes.get(place.id)!, ...place }]))
    return { nodes: byTopic, shape: growTopics(byTopic, growCrown) }
  }
  return { nodes, shape: growCrown(nodes) }
}

export function specimen(chat: Summary, reflected: boolean, graph?: GraphData) {
  const crown = graph ? detailed(graph, reflected) : gardenCrown(chat, reflected)
  if (!crown?.shape.size) return
  const { nodes, shape } = crown
  const tips = [...shape.values()].map((g) => g.leaf)
  const top = Math.max(1, ...tips.map((p) => p[1]))
  const phase = seed(chat.id + 'wind')
  const angle = (seed(chat.id + 'azimuth') - 0.5) * 0.83
  const lean = (seed(chat.id + 'bend') - 0.5) * 0.2
  const horizontal = ([x, y, z]: Point3) => x + z * angle + lean * y * (y / top)
  const dx = Math.min(410 / Math.max(0.1, ...tips.map((p) => Math.abs(horizontal(p)))), 1410 / top)
  const dy = 900 / top
  const turns = new Map(graph?.turns.map((turn) => [turn.id, turn]))
  const project = (p: Point3) => ({ x: 500 + dx * horizontal(p), y: 974 - p[1] * dy })
  const leaves = [...shape].map(([id, g]) => ({
    ...project(g.leaf),
    id,
    turn: turns.get(id),
    empty: nodes.get(id)!.empty,
    number: nodes.get(id)!.depth + 1,
  }))
  const path = (line: Spline, bend: (p: Point3) => Point3) => {
    const point = (p: Point3) => {
      const { x, y } = project(bend(p))
      return x.toFixed(1) + ',' + y.toFixed(1)
    }
    return 'M' + point(line[0]) + 'C' + point(line[1]) + ' ' + point(line[2]) + ' ' + point(line[3])
  }
  function draw(seconds?: number) {
    const bend = windField(top, phase, seconds)
    let stems = '',
      twigs = ''
    const points = []
    for (const g of shape.values()) {
      stems += path(g.stem, bend)
      if (g.twig) twigs += path(g.twig, bend)
      points.push(project(bend(g.leaf)))
    }
    return { stems, twigs, points }
  }
  function trace(turn: string) {
    let id: string | undefined = turn
    const parts: string[] = []
    while (id) {
      const g = shape.get(id)!
      parts.unshift(path(g.stem, (p) => p))
      if (id === turn && g.twig) parts.push(path(g.twig, (p) => p))
      id = nodes.get(id)?.parent
    }
    return parts.map((part, i) => (i ? part.slice(part.indexOf('C')) : part)).join('')
  }
  return { leaves, trace, draw }
}

export const wrapIndex = (index: number, count: number) => ((index % count) + count) % count

// A short winding path with distinct near and distant ranks. Each chat can
// appear only once, including at the seam between the last and first trees.
export function nearby(index: number, count: number) {
  const before = Math.min(4, Math.floor((count - 1) / 2))
  const after = Math.min(4, count - 1 - before)
  return Array.from({ length: before + after + 1 }, (_, i) => {
    const slot = i - before
    return { slot, index: wrapIndex(index + slot, count) }
  })
}

export function placement(slot: number, chat: Summary, count: number) {
  const rank = Math.abs(slot)
  const direction = Math.sign(slot)
  const spread = [0, 28, 46, 15, 37][rank]
  const x = count === 2 ? (slot ? 77 : 34) : 50 + direction * spread
  const y = [73, 62, 69, 54, 51][rank] + (rank ? (seed(chat.id + 'soil') - 0.5) * 8 : 0)
  const depth = [1, 0.62, 0.49, 0.3, 0.22][rank]
  const growth = Math.min(1, 0.51 + Math.log2(chat.questions + 1) * 0.12)
  const h = depth * growth
  const width = Math.min(
    1,
    0.42 + 0.17 * Math.log2(1 + chat.branches.length) + 0.04 * Math.min(6, chat.questions),
  )
  return { x, y, h, width, layer: [6, 5, 4, 2, 1][rank], alpha: [1, 0.8, 0.58, 0.42, 0.3][rank] }
}

// Clip each tap target at the perpendicular bisectors of overlapping neighbours.
// This leaves the entire 30px target available for isolated leaves and makes
// even the centre of a densely packed leaf clickable regardless of DOM order.
export function hitRegions(points: { x: number; y: number }[], width: number, height: number) {
  const r = 15
  const projected = points.map((p) => ({ x: (p.x * width) / 1000, y: (p.y * height) / 1000 }))
  return projected.map((p) => {
    let corners = [
      [-r, -r],
      [r, -r],
      [r, r],
      [-r, r],
    ]
    let clipped = false
    for (const q of projected) {
      const dx = q.x - p.x,
        dy = q.y - p.y,
        d2 = dx * dx + dy * dy
      if (!d2 || d2 >= 8 * r * r) continue
      const side = ([x, y]: number[]) => x * dx + y * dy - d2 / 2
      const next: number[][] = []
      for (let i = 0; i < corners.length; i++) {
        const a = corners[i],
          b = corners[(i + 1) % corners.length]
        const u = side(a),
          v = side(b)
        if (u <= 0) next.push(a)
        if (u <= 0 !== v <= 0) {
          const t = u / (u - v)
          next.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])])
          clipped = true
        }
      }
      corners = next
    }
    return clipped
      ? 'polygon(' +
          corners.map(([x, y]) => (x + r).toFixed(2) + 'px ' + (y + r).toFixed(2) + 'px').join(',') +
          ')'
      : ''
  })
}
