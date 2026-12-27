import type { Shoot, TreePosition } from '../state/graph'
import type { Point3, Spline } from '../../../tree/visualizers'
import { orbit } from './treeCamera'

// Scale about the attachment point in world space. Keep the original
// framing so shortening model stems never zooms in on the rest of the tree.
function compactIdea([root, a, b, tip]: Spline): Spline {
  const [x, y, z] = root
  const scale = 0.42
  const closer = ([u, v, w]: Point3): Point3 => [
    x + (u - x) * scale,
    y + (v - y) * scale,
    z + (w - z) * scale,
  ]
  return [root, closer(a), closer(b), closer(tip)]
}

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

export function attachView(
  svg: SVGSVGElement,
  shoots: Shoot[],
  onZoom: (zoom: number) => void,
  prior?: TreePosition,
) {
  const stems = svg.querySelectorAll<SVGPathElement>('.tree-lines > path')
  const twigs = svg.querySelectorAll<SVGPathElement>('.tree-twigs > path')
  let twigIndex = 0
  const leaves = svg.querySelectorAll<SVGGElement>('.tree-leaves > g')
  const strokes = svg.querySelectorAll<SVGPathElement>('.tree-segment')
  const thoughts = svg.querySelectorAll<SVGGElement>('.tree-idea')
  let next = 0
  const ground = svg.querySelectorAll<SVGPathElement>('.tree-ground path')
  const layers = shoots.map(({ stem, leaf, step, petioles, twig }, i) => ({
    twig: twig && { curve: twig, element: twigs[twigIndex++] },
    stem,
    leaf,
    depth: step.depth,
    branch: stems[i],
    node: leaves[i],
    topic: leaves[i].querySelector<SVGTextElement>('.topic-tip'),
    hit: strokes[i],
    ideas: petioles.map((petiole, index) => {
      const item = thoughts[next++]
      return {
        petiole: step.ideas?.[index]?.kind === 'model' ? compactIdea(petiole) : petiole,
        item,
        stalk: item.querySelector<SVGPathElement>('.idea-stalk')!,
        tip: item.querySelector<SVGGElement>('.idea-tip')!,
        label: item.querySelector<SVGTextElement>('text')!,
      }
    }),
  }))
  const points = shoots.flatMap(({ stem, petioles, twig }) => [...stem, ...(twig ?? []), ...petioles.flat()])
  const height = Math.max(...shoots.map((s) => s.leaf[1]))
  // Fit the whole crown on mobile, including one-sided nested conversations.
  const bounds = (axis: number) => {
    const values = points.map((p) => p[axis])
    return (Math.min(-height * 0.22, ...values) + Math.max(height * 0.22, ...values)) / 2
  }
  const center: Point3 = [bounds(0), 0, bounds(2)]
  const radius = Math.max(
    ...points.map(([x, , z]) => Math.hypot(x - center[0], z - center[2])),
    Math.hypot(center[0], center[2]) + height * 0.22,
  )
  const plane = base(height * 0.19)
  const depth = Math.max(...layers.map((v) => v.depth))
  const animations: Animation[] = []
  // Leave space above the crown for topic labels and the layout controls.
  const frame = shoots[0].step.topic
    ? {
        yaw: 0.21,
        tilt: 0.18,
        fit: (w: number, h: number) =>
          Math.max(1, Math.min((w - 98) / (2 * radius), (h - 178) / (height + radius * 0.3))),
      }
    : undefined

  // Orthographic projection preserves cubic Bézier curves exactly. Only their
  // control points need projecting. Leave the DOM alone between interactions.
  const camera = orbit(
    svg,
    height,
    radius,
    center,
    (project, zoom) => {
      // Scale dots and hit targets with the projected distance between questions.
      const gap = project([0, 0, 0])[1] - project([0, height / (depth + 1), 0])[1]
      const width = svg.clientWidth,
        heightPx = svg.clientHeight
      svg.style.setProperty('--tree-gap', gap.toFixed(2) + 'px')
      svg.toggleAttribute('data-dense', gap < 16 || zoom < 0.54)
      svg.toggleAttribute('data-detail', zoom >= 1.28)

      function xy(v: Point3) {
        const [x, y] = project(v)
        return x.toFixed(2) + ',' + y.toFixed(2)
      }
      function curve(el: SVGPathElement, points: Spline) {
        const d = 'M' + xy(points[0]) + 'C' + xy(points[1]) + ' ' + xy(points[2]) + ' ' + xy(points[3])
        el.setAttribute('d', d)
        el.style.opacity = String(0.58 + 0.28 * project(points[3])[2])
        return d
      }
      plane.forEach((paths, i) =>
        ground[i].setAttribute('d', paths.map((p) => 'M' + p.map(xy).join('L')).join('')),
      )
      // Reserve space around every question. Labels are optional, targets are not.
      const occupied: { x: number; y: number; end: number }[] = []
      for (const { stem, leaf, branch, node, hit, twig } of layers) {
        const line = curve(branch, stem)
        hit.setAttribute('d', twig ? line + curve(twig.element, twig.curve) : line)
        const [x, y, z] = project(leaf)
        node.setAttribute('transform', 'translate(' + x + ',' + y + ')')
        node.style.opacity = String(0.79 + 0.2 * z)
        occupied.push({ x: x - 11, y, end: x + 11 })
      }
      for (const { topic, leaf } of layers) {
        if (!topic) continue
        const [tip, top] = project(leaf)
        const half = (topic.textContent?.length ?? 0) * 3.8,
          y = top - 26
        const x = Math.max(half + 6, Math.min(width - half - 6, tip))
        topic.setAttribute('x', String(x - tip))
        const fits =
          Math.abs(x - tip) < half &&
          x > half &&
          x + half < width &&
          y > 53 &&
          y < heightPx - 40 &&
          !occupied.some((box) => Math.abs(box.y - y) < 15 && box.x < x + half + 6 && box.end > x - half - 6)
        topic.style.display = fits ? '' : 'none'
        if (fits) occupied.push({ x: x - half, y, end: x + half })
      }
      for (const { ideas } of layers) {
        for (const { petiole, stalk, tip, label } of ideas) {
          curve(stalk, petiole)
          const [x, y] = project(petiole[3])
          tip.setAttribute('transform', 'translate(' + x + ',' + y + ')')
          const right = x > project(petiole[0])[0]
          label.setAttribute('text-anchor', right ? 'start' : 'end')
          label.setAttribute('x', right ? '10' : '-10')
          const length = (label.textContent?.length ?? 0) * 7
          const start = right ? x + 10 : x - 10 - length
          const end = start + length
          const fits =
            start > 5 &&
            end < width - 5 &&
            y > 48 &&
            y < heightPx - 48 &&
            !occupied.some((box) => Math.abs(box.y - y) < 16 && box.x < end + 8 && box.end > start - 8)
          label.toggleAttribute('data-fits', fits)
          if (fits) occupied.push({ x: start, y, end })
        }
      }
      onZoom(Math.round(zoom * 100))
    },
    prior,
    frame,
  )
  function stop() {
    for (const a of animations.splice(0)) a.cancel()
  }
  function grow() {
    stop()
    const duration = Math.min(310, 1480 / (depth + 2))
    function draw(path: SVGPathElement, delay: number) {
      animations.push(
        path.animate(
          [
            { strokeDasharray: '1', strokeDashoffset: '1' },
            { strokeDasharray: '1', strokeDashoffset: '0' },
          ],
          { duration, delay, fill: 'backwards' },
        ),
      )
    }
    for (const { depth: d, branch, node, ideas, twig } of layers) {
      const delay = duration * d
      draw(branch, delay)
      if (twig) draw(twig.element, delay + duration)
      for (const { item } of ideas) {
        animations.push(
          item.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: Math.max(80, duration * 0.6),
            delay: delay + duration,
            fill: 'backwards',
          }),
        )
      }
      animations.push(
        node.animate([{ visibility: 'hidden' }, { visibility: 'visible' }], {
          delay: delay + duration * (twig ? 2 : 1),
          duration: 1,
          fill: 'backwards',
        }),
      )
    }
  }
  return {
    ...camera,
    grow,
    reveal: (i: number, idea?: number) =>
      camera.reveal(idea === undefined ? shoots[i].leaf : layers[i].ideas[idea].petiole[3]),
    dispose() {
      stop()
      camera.dispose()
    },
  }
}
