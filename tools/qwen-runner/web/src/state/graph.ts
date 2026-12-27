import { topology, type TreeNode } from '../../../tree/topology'
import type { Geometry, Visualizer, Point3, Spline, TreeLayout } from '../../../tree/visualizers'
import type { GraphData, Topic } from '../api/owner'

export type Step = GraphData['turns'][number] & {
  parent?: string
  depth: number
  lane: number
  title: string
  topic?: string
  topicEnd?: boolean
  fork?: GraphData['branches'][number]
  empty?: boolean
}

export function layout(graph: GraphData) {
  const branches = new Map(graph.branches.map((b) => [b.id, b]))
  const turns = new Map(graph.turns.map((t) => [t.id, t]))
  const { nodes: shape, last } = topology(graph)
  const nodes = new Map<string, Step>()
  for (const { id, branch, depth, parent, lane, empty, fork } of shape.values()) {
    const info = branches.get(branch)
    const turn = turns.get(id) ?? { id, branch, question: 'Задать первый вопрос', preview: '', notes: 0 }
    nodes.set(id, {
      ...turn,
      depth,
      parent,
      lane,
      empty,
      title: info?.title ?? 'Основная линия',
      fork: fork ? info : undefined,
    })
  }
  return { nodes, last }
}
// Topic edges describe a reading order, never a real fork. Keep branch and
// turn IDs unchanged so opening a question still targets its original chat.
export function byTopic(graph: GraphData, original: Map<string, Step>, topics: Topic[]) {
  const nodes = new Map<string, Step>()
  const pending = new Set(graph.turns.map((t) => t.id))
  const groups: Topic[] = []
  function add(title: string, ids: string[]) {
    const turns = ids.filter((id) => pending.delete(id))
    if (!turns.length) return
    const lane = groups.length
    groups.push({ title, turns })
    turns.forEach((id, depth) => {
      const step = original.get(id)!
      nodes.set(id, {
        ...step,
        topic: title,
        topicEnd: depth === turns.length - 1,
        lane,
        depth,
        parent: turns[depth - 1],
      })
    })
  }
  for (const group of topics) add(group.title, group.turns)
  const remaining = pending.size
  if (remaining) add('Без разбора', [...pending])
  return { nodes, groups, remaining }
}

export type Shoot = Geometry & { step: Step }

// Trusted layout modules operate only on shape. The reader keeps all text.
export function project(nodes: Map<string, Step>, grow: Visualizer['grow']) {
  const shape = new Map<string, TreeNode>()
  for (const { id, branch, parent, depth, lane, empty, fork, ideas } of nodes.values())
    shape.set(id, {
      id,
      branch,
      parent,
      depth,
      lane,
      empty: !!empty,
      fork: !!fork,
      ideaCount: ideas?.length ?? 0,
    })
  const geometry = nodes.values().next().value?.topic ? growTopics(shape, grow) : grow(shape)
  const result = new Map<string, Shoot>()
  for (const [id, step] of nodes) {
    const curve = geometry.get(id)
    if (!curve) throw Error('Нет геометрии узла ' + id)
    result.set(id, { ...curve, step })
  }
  return result
}

// Both renderers expect one root. Give separate topic columns a common
// geometric origin without turning it into a selectable fake question.
export function growTopics(nodes: ReadonlyMap<string, TreeNode>, grow: Visualizer['grow']) {
  const root = ':topics'
  const shape = new Map<string, TreeNode>()
  shape.set(root, { id: root, branch: root, depth: 0, lane: 0, empty: true, fork: false, ideaCount: 0 })
  for (const node of nodes.values())
    shape.set(node.id, {
      ...node,
      parent: node.parent ?? root,
      depth: node.depth + 1,
      fork: !node.parent && node.lane > 0,
    })
  const geometry = grow(shape)
  const origin = geometry.get(root)!.stem[3]
  const shift = ([x, y, z]: Point3): Point3 => [x - origin[0], y - origin[1], z - origin[2]]
  const spline = (curve: Spline) => curve.map(shift) as Spline
  const result = new Map<string, Geometry>()
  for (const id of nodes.keys()) {
    const curve = geometry.get(id)!
    result.set(id, {
      stem: spline(curve.stem),
      twig: curve.twig && spline(curve.twig),
      leaf: shift(curve.leaf),
      petioles: curve.petioles.map(spline),
    })
  }
  return result
}

export function ancestry(nodes: Map<string, Step>, id: string) {
  const path = new Set<string>()
  let current = nodes.get(id)
  while (current) {
    path.add(current.id)
    current = current.parent ? nodes.get(current.parent) : undefined
  }
  return path
}
// Share one return point across all forks of a conversation. Only keep IDs
// and view coordinates here, never the graph or the user's text.
type Viewport = { zoom: number; x: number; y: number }
export type TreePosition = Viewport & { yaw: number; tilt: number }
export type MapPlacement = {
  plane?: Viewport & { selected: string }
  camera?: TreePosition & { selected: string }
}
export type MapFocus = { id: string; idea?: string }
export type MapView = {
  focus?: MapFocus
  scroll?: number
  tree?: boolean
  layout?: TreeLayout
  reflected?: boolean
  original: MapPlacement
  topics: MapPlacement
}

export type MapProps = {
  placement?: MapPlacement
  nodes: Map<string, Step>
  current?: string
  selected: string
  select: (id: string) => void
  visit: (step: Step) => void
}
