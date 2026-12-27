import { topology, type TreeNode } from '../../../tree/topology'
import type { Geometry, Visualizer } from '../../../tree/visualizers'
import type { GraphData } from '../api/owner'

export type Step = GraphData['turns'][number] & {
  parent?: string
  depth: number
  lane: number
  title: string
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
  const geometry = grow(shape)
  const result = new Map<string, Shoot>()
  for (const [id, step] of nodes) {
    const curve = geometry.get(id)
    if (!curve) throw Error('Нет геометрии узла ' + id)
    result.set(id, { ...curve, step })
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
export type MapProps = {
  nodes: Map<string, Step>
  current?: string
  selected: string
  select: (id: string) => void
  visit: (step: Step) => void
}
