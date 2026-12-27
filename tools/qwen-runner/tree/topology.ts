// Minimum input shared by full documents and projected conversation maps.
type Source = {
  turns: readonly { id: string; branch: string; ideas?: readonly unknown[] }[]
  branches: readonly { id: string; at: string }[]
}
type NodeData = {
  id: string
  parent?: string
  branch: string
  fork: boolean
  depth: number
  lane: number
  empty: boolean
  ideaCount: number
}
export type TreeNode = Readonly<NodeData>

export function topology(graph: Source) {
  const branches = new Map(graph.branches.map((b) => [b.id, b]))
  const last = new Map<string, string>()
  const nodes = new Map<string, NodeData>()
  const children = new Map<string, NodeData[]>()
  function add(turn: Source['turns'][number], empty = false) {
    const { id, branch } = turn
    const previous = last.get(branch)
    const fork = !previous && branches.has(branch)
    const parent = previous ?? branches.get(branch)?.at
    const step = {
      id,
      branch,
      parent,
      fork,
      empty,
      ideaCount: turn.ideas?.length ?? 0,
      depth: parent ? nodes.get(parent)!.depth + 1 : 0,
      lane: 0,
    }
    nodes.set(id, step)
    last.set(branch, id)
    if (parent) {
      const siblings = children.get(parent) ?? []
      if (fork) siblings.push(step)
      else siblings.unshift(step)
      children.set(parent, siblings)
    }
  }
  for (const turn of graph.turns) add(turn)
  for (const { id } of graph.branches) {
    if (!last.has(id)) add({ id: 'empty:' + id, branch: id }, true)
  }
  // A continuation keeps its column even in interleaved histories.
  const stack = [...nodes.values()].filter((n) => !n.parent)
  let lane = 0
  while (stack.length) {
    const step = stack.pop()!
    if (step.fork) lane++
    step.lane = lane
    const next = children.get(step.id) ?? []
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i])
  }
  return { nodes: nodes as ReadonlyMap<string, TreeNode>, last }
}
