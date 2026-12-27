import { readTree, type TreeDocument, type TreeTopic, type TreeView } from './document.mjs'
import { topology, type TreeNode } from './topology.js'
import { visualizers, type Visualizer, type Geometry, type Point3, type Spline } from './visualizers.js'

// Both the app and independent renderers use the same derived reading order.
export function topicLanes(turns: readonly { id: string }[], topics: TreeTopic[]) {
  const pending = new Set(turns.map((t) => t.id))
  const groups: TreeTopic[] = []
  const lanes: { id: string; lane: number; depth: number; parent?: string }[] = []
  function add(title: string, ids: string[]) {
    const turns = ids.filter((id) => pending.delete(id))
    if (!turns.length) return
    const lane = groups.length
    groups.push({ title, turns })
    turns.forEach((id, depth) => lanes.push({ id, lane, depth, parent: turns[depth - 1] }))
  }
  for (const group of topics) add(group.title, group.turns)
  const remaining = pending.size
  if (remaining) add('Без разбора', [...pending])
  return { lanes, groups, remaining }
}

// Both renderers expect one root. Give separate topic columns a common
// geometric origin without turning it into a selectable fake question.
export function growTopics(nodes: ReadonlyMap<string, TreeNode>, grow: Visualizer['grow']) {
  const root = ':topics'
  const shape = new Map<string, TreeNode>()
  shape.set(root, {
    id: root,
    branch: root,
    depth: 0,
    lane: 0,
    empty: true,
    fork: false,
    ideaCount: 0,
  })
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

// Scale about the attachment point in world space. Keep the original
// framing so shortening model stems never zooms in on the rest of the tree.
export function compactIdea([root, a, b, tip]: Spline): Spline {
  const [x, y, z] = root
  const scale = 0.42
  const closer = ([u, v, w]: Point3): Point3 => [
    x + (u - x) * scale,
    y + (v - y) * scale,
    z + (w - z) * scale,
  ]
  return [root, closer(a), closer(b), closer(tip)]
}

export type TreeScene = {
  nodes: ReadonlyMap<string, TreeNode>
  geometry: ReadonlyMap<string, Geometry>
}

export function treeScene(
  tree: TreeDocument,
  options: {
    visualizer?: Visualizer
    structure?: TreeView['structure']
  } = {},
): TreeScene {
  const doc = readTree(tree)
  const original = topology(doc).nodes
  const renderer = options.visualizer ?? visualizers.find((v) => v.id === doc.view?.layout) ?? visualizers[0]
  const thematic = (options.structure ?? doc.view?.structure) === 'topics'
  let nodes = original
  if (thematic) {
    if (!doc.topics) throw Error('В дереве нет тем.')
    const { lanes } = topicLanes(doc.turns, doc.topics)
    nodes = new Map(lanes.map((place) => [place.id, { ...original.get(place.id)!, ...place, fork: false }]))
  }
  const raw = thematic ? growTopics(nodes, renderer.grow) : renderer.grow(nodes)
  const geometry = new Map<string, Geometry>()
  for (const id of nodes.keys()) {
    const curve = raw.get(id)
    if (!curve) throw Error('Нет геометрии узла ' + id)
    // The portable document includes only model ideas, never personal notes.
    geometry.set(
      id,
      renderer === visualizers[0] && curve.petioles.length
        ? { ...curve, petioles: curve.petioles.map(compactIdea) }
        : curve,
    )
  }
  return { nodes, geometry }
}
