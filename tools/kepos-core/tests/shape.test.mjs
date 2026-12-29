// Compare the actual portable TypeScript renderer against the installed Rust
// worker on seeded, interleaved histories. No compiled tree package required.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { projectGraph } from '../../qwen-runner/kepos/core-graph.mjs'
import { bindCore, createCoreHost, CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'

const web = new URL('../../qwen-runner/web/package.json', import.meta.url)
const { require: load } = createRequire(web)('tsx/cjs/api')
const { topology } = load('../tree/topology.ts', fileURLToPath(web))
const { hostTopology } = load('./src/state/graph.ts', fileURLToPath(web))

function example(seed) {
  let n = Math.imul(seed, 0x9e3779b1)
  const next = (size) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    return Math.floor((n / 2 ** 32) * size)
  }
  const graph = { turns: [], branches: [], title: 'private-title' }
  const count = 1 + next(200)
  for (let i = 0; i < count; i++) {
    const branch = next(graph.branches.length + 1)
    graph.turns.push({
      id: 'private-turn-' + i,
      branch: branch ? 'private-fork-' + branch : 'root',
      question: 'private-question',
      preview: 'private-preview',
      notes: 0,
    })
    for (let j = next(4) === 0 ? 2 : next(2); j > 0 && graph.branches.length < 200; j--)
      graph.branches.push({
        id: 'private-fork-' + (graph.branches.length + 1),
        at: graph.turns[next(i + 1)].id,
        title: 'private-branch',
      })
  }
  return graph
}

test('the Rust shape matches the TypeScript tree, including empty branches and the last turn on each lane', async (t) => {
  const host = createCoreHost()
  t.after(() => host.stop())
  const project = bindCore(host, projectGraph)
  let turns = 0,
    branches = 0
  for (let seed = 1; seed <= 256; seed++) {
    const graph = example(seed)
    turns += graph.turns.length
    branches += graph.branches.length
    const actual = await project(graph, t.signal)
    assert.equal(actual.treeShape.version, 1)
    assert.deepEqual(hostTopology(actual), topology(graph), 'seed ' + seed)
    assert.ok(!('treeShape' in graph))
  }
  t.diagnostic('256 maps, ' + turns + ' turns, ' + branches + ' branches')
})

test('workers see indices only and malformed results never replace the original map', async (t) => {
  const graph = example(8)
  const project = (reply) =>
    bindCore(
      {
        withCore: (_signal, use) =>
          use((event) => {
            assert.equal(event.type, 'shape')
            assert.doesNotMatch(JSON.stringify(event), /private|title|preview|question|text/)
            return reply()
          }),
      },
      projectGraph,
    )(graph, t.signal)
  const original = await projectGraph(graph, t.signal)
  for (const damage of [
    (rows) => rows.pop(),
    (rows) => {
      rows[0][1] = 0
    },
    (rows) => {
      rows[0][0] = 'private-fork-1'
    },
    (rows) => {
      rows[1][2] = 10000
    },
    (rows) => {
      rows[1][3] = -1
    },
    (rows) => {
      rows[0].push('private')
    },
  ]) {
    const nodes = structuredClone(original.treeShape.nodes)
    damage(nodes)
    assert.equal(await project(() => ({ type: 'tree_shape', nodes })), graph)
  }
  assert.equal(await project(() => ({ type: 'invalid_tree' })), graph)
  assert.equal(
    await project(() => {
      throw new CoreTransportError()
    }),
    graph,
  )
  await assert.rejects(projectGraph(graph, AbortSignal.abort()), { name: 'AbortError' })
})
