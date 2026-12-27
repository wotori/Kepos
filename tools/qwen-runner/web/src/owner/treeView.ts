import type { Point3, Shoot, Spline } from '../state/growth'
import { orbit } from './treeCamera'

// A small reference plane makes the camera angle visible even for one question.
function base(radius: number) {
  function ring(r: number): Point3[] {
    return Array.from({ length: 97 }, (_, i) => {
      const a = (i * Math.PI) / 48
      return [Math.cos(a) * r, 0, Math.sin(a) * r]
    })
  }
  const ticks: Point3[][] = []
  for (let i = 0; i < 32; i++) {
    const a = (i * Math.PI) / 16
    ticks.push(
      [0.98, i % 8 ? 1.03 : 1.11].map((r) => [radius * r * Math.cos(a), 0, radius * r * Math.sin(a)]),
    )
  }
  return [[ring(radius)], [ring(radius * 0.69)], ticks]
}

export function attachView(svg: SVGSVGElement, shoots: Shoot[], onZoom: (zoom: number) => void) {
  const stems = svg.querySelectorAll<SVGGElement>('.tree-lines > g')
  const leaves = svg.querySelectorAll<SVGGElement>('.tree-leaf')
  const ground = svg.querySelectorAll<SVGPathElement>('.tree-ground path')
  const layers = shoots.map(({ stem, twig, leaf, step }, i) => ({
    stem,
    twig,
    leaf,
    depth: step.depth,
    branch: stems[i].children[0] as SVGPathElement,
    petiole: stems[i].children[1] as SVGPathElement | undefined,
    node: leaves[i],
  }))
  const points = shoots.flatMap(({ stem, twig }) => [...stem, ...(twig ?? [])])
  const height = Math.max(...points.map((p) => p[1]))
  const radius = Math.max(...points.map(([x, , z]) => Math.hypot(x, z)), height * 0.24)
  const plane = base(height * 0.19)
  const depth = Math.max(...layers.map((v) => v.depth))
  const animations: Animation[] = []

  // Orthographic projection preserves cubic Bézier curves exactly. Only their
  // control points need projecting. Leave the DOM alone between interactions.
  const camera = orbit(svg, height, radius, (project, zoom) => {
    function xy(v: Point3) {
      const [x, y] = project(v)
      return x.toFixed(2) + ',' + y.toFixed(2)
    }
    function curve(el: SVGPathElement, points: Spline) {
      el.setAttribute(
        'd',
        'M' + xy(points[0]) + 'C' + xy(points[1]) + ' ' + xy(points[2]) + ' ' + xy(points[3]),
      )
      el.style.opacity = String(0.58 + 0.28 * project(points[3])[2])
    }
    plane.forEach((paths, i) =>
      ground[i].setAttribute('d', paths.map((p) => 'M' + p.map(xy).join('L')).join('')),
    )
    for (const { stem, twig, leaf, branch, petiole, node } of layers) {
      curve(branch, stem)
      if (twig && petiole) curve(petiole, twig)
      const [x, y, z] = project(leaf)
      node.setAttribute('transform', 'translate(' + x + ',' + y + ')')
      node.style.opacity = String(0.79 + 0.2 * z)
    }
    onZoom(Math.round(zoom * 100))
  })
  function stop() {
    for (const a of animations.splice(0)) a.cancel()
  }
  function grow() {
    stop()
    const duration = Math.min(310, 1480 / (depth + 2))
    for (const { depth: d, branch, petiole, node } of layers) {
      const delay = duration * d
      const draw = (line: SVGPathElement, at: number) => {
        animations.push(
          line.animate(
            [
              { strokeDasharray: '1', strokeDashoffset: '1' },
              { strokeDasharray: '1', strokeDashoffset: '0' },
            ],
            {
              duration,
              delay: at,
              fill: 'backwards',
            },
          ),
        )
      }
      draw(branch, delay)
      if (petiole) draw(petiole, delay + duration)
      animations.push(
        node.animate([{ visibility: 'hidden' }, { visibility: 'visible' }], {
          delay: delay + duration * (petiole ? 2 : 1),
          duration: 1,
          fill: 'backwards',
        }),
      )
    }
  }
  return {
    ...camera,
    grow,
    reveal: (i: number) => camera.reveal(shoots[i].leaf),
    dispose() {
      stop()
      camera.dispose()
    },
  }
}
