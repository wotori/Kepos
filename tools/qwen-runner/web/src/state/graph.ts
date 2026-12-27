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
  const last = new Map<string, string>()
  const nodes = new Map<string, Step>()
  const children = new Map<string, Step[]>()
  function add(turn: GraphData['turns'][number], empty = false) {
    const branch = branches.get(turn.branch)
    const previous = last.get(turn.branch)
    const fork = previous ? undefined : branch
    const parent = previous ?? fork?.at
    const step: Step = {
      ...turn,
      parent,
      depth: parent ? nodes.get(parent)!.depth + 1 : 0,
      lane: 0,
      title: branch?.title ?? 'Основная линия',
      fork,
      empty,
    }
    nodes.set(step.id, step)
    last.set(step.branch, step.id)
    if (parent) {
      const siblings = children.get(parent) ?? []
      if (fork) siblings.push(step)
      else siblings.unshift(step)
      children.set(parent, siblings)
    }
  }
  for (const turn of graph.turns) add(turn)
  for (const branch of graph.branches) {
    if (!last.has(branch.id))
      add(
        {
          id: 'empty:' + branch.id,
          branch: branch.id,
          question: 'Задать первый вопрос',
          preview: '',
          notes: 0,
        },
        true,
      )
  }
  // A continuation keeps its column. Finish its whole subtree before
  // reserving the next column for a fork, even in interleaved histories.
  const stack = [...nodes.values()].filter((n) => !n.parent)
  let lane = 0
  while (stack.length) {
    const step = stack.pop()!
    if (step.fork) lane++
    step.lane = lane
    const next = children.get(step.id) ?? []
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i])
  }
  return { nodes, last }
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
