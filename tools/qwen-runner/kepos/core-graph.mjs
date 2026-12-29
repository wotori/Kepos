// Optional rendering metadata. Only positions enter the worker. Clients still
// resolve labels, links, notes and empty branches from this exact snapshot.
import { topology } from './core-history.mjs'
import { withCore, CoreTransportError } from './core-transport.mjs'

function positionsOnly(nodes, tree) {
  if (!Array.isArray(nodes)) return false
  const { turns, forks } = tree
  const occupied = new Set(turns)
  const owners = turns.slice()
  for (let i = 1; i <= forks.length; i++) if (!occupied.has(i)) owners.push(i)
  if (nodes.length !== owners.length) return false
  const last = new Map()
  return nodes.every((row, i) => {
    if (!Array.isArray(row) || row.length !== 4) return false
    const [branch, parent, depth, lane] = row
    if (
      !Number.isInteger(branch) ||
      branch !== owners[i] ||
      parent !== (last.get(branch) ?? (branch ? forks[branch - 1].at : null)) ||
      (parent !== null &&
        (!Number.isInteger(parent) || parent < 0 || parent >= i || parent >= turns.length)) ||
      depth !== (parent === null ? 0 : nodes[parent][2] + 1) ||
      !Number.isInteger(lane) ||
      lane < 0 ||
      lane > forks.length
    )
      return false
    last.set(branch, i)
    return true
  })
}

// Keep the host-side boundary check when the SQLite reader has already
// computed the layout. Never forward unvalidated fields from a worker.
export function withCheckedLayout(graph, shape) {
  if (shape?.version === 1 && positionsOnly(shape.nodes, topology(graph, 'root', true)))
    return { ...graph, treeShape: { version: 1, nodes: shape.nodes } }
  return graph
}

// No I/O inside a history transaction. Missing layout metadata is harmless:
// older clients and the static site already compute it locally. A display
// hint can never enable a tool, change a branch or supply a navigation ID.
export async function projectGraph(graph, signal) {
  signal?.throwIfAborted()
  const tree = topology(graph, 'root', true)
  try {
    const reply = await withCore(signal, (request) => request({ type: 'shape', tree }))
    signal?.throwIfAborted()
    if (reply.type === 'tree_shape' && positionsOnly(reply.nodes, tree))
      return { ...graph, treeShape: { version: 1, nodes: reply.nodes } }
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof CoreTransportError)) throw error
  }
  return graph
}
