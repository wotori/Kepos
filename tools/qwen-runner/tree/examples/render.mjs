// Example consumer. Copy this file to any ESM app with @kepos/tree installed.
import { readFileSync, statSync } from 'node:fs'
import { maxBytes, parseTree, sceneSvg, treeScene, visualizers } from '@kepos/tree'

const [filename, mode = 'saved'] = process.argv.slice(2)
if (!filename || statSync(filename).size > maxBytes) throw Error('Expected a JSON file up to 4 MiB')
const doc = parseTree(readFileSync(filename, 'utf8'))

// Only this application decides which code to run. The file supplies data.
const grid = {
  id: 'grid',
  label: 'Grid',
  hint: 'One column per branch',
  legend: 'Each dot is a question',
  grow(nodes) {
    const shape = new Map()
    for (const node of nodes.values()) {
      const start = node.parent ? shape.get(node.parent).leaf : [0, 0, 0]
      const leaf = [node.lane, node.depth + 1, 0]
      const bend = [leaf[0], start[1], 0]
      shape.set(node.id, { stem: [start, bend, bend, leaf], leaf, petioles: [] })
    }
    return shape
  },
}
const visualizer = [...visualizers, grid].find((v) => v.id === mode)
if (!visualizer && mode !== 'saved') throw Error('Choose saved, lines, crown or grid')
const scene = treeScene(doc, { visualizer, structure: mode === 'saved' ? undefined : 'original' })
process.stdout.write(sceneSvg(scene))
