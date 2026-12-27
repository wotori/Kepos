import type { TreeNode } from './topology.js'
import { visualizers, type Visualizer, type Spline, type Point3 } from './visualizers.js'

// Portable static SVG. Only finite coordinates and numeric indices enter the markup.
export function treeSvg(nodes: ReadonlyMap<string, TreeNode>, renderer: Visualizer = visualizers[0]) {
  const shape = renderer.grow(nodes)
  const points: Point3[] = []
  const edges: string[] = []
  const tips: string[] = []
  const n = (x: number) => {
    if (!Number.isFinite(x)) throw Error('Invalid tree coordinate')
    return Number(x.toFixed(4))
  }
  const xy = ([x, y]: Point3) => n(x) + ',' + n(-y)
  function draw(line: Spline) {
    points.push(...line)
    edges.push('M' + xy(line[0]) + 'C' + line.slice(1).map(xy).join(' '))
  }
  for (const [id, node] of nodes) {
    const curve = shape.get(id)
    if (!curve) throw Error('Missing geometry')
    draw(curve.stem)
    if (curve.twig) draw(curve.twig)
    for (const line of curve.petioles) draw(line)
    const [x, y] = curve.leaf
    points.push(curve.leaf)
    tips.push(
      '<circle data-index="' +
        tips.length +
        '" cx="' +
        n(x) +
        '" cy="' +
        n(-y) +
        '" r=".065"' +
        (node.empty ? ' fill="none" stroke="currentColor" stroke-width=".02"' : '') +
        '/>',
    )
  }
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => -p[1])
  const left = Math.min(0, ...xs) - 0.25,
    top = Math.min(0, ...ys) - 0.25
  const box = [left, top, Math.max(0, ...xs) - left + 0.25, Math.max(0, ...ys) - top + 0.25].map(n).join(' ')
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' +
    box +
    '" fill="currentColor"><path d="' +
    edges.join('') +
    '" fill="none" stroke="currentColor" stroke-width=".016"/>' +
    tips.join('') +
    '</svg>'
  )
}
