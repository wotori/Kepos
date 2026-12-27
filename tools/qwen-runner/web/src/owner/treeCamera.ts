import type { Point3 } from '../../../tree/visualizers'

type Draw = (project: (p: Point3) => Point3, zoom: number) => void

export type Position = { yaw: number; tilt: number; zoom: number; x: number; y: number }
export function orbit(
  svg: SVGSVGElement,
  height: number,
  radius: number,
  center: Point3,
  draw: Draw,
  prior?: Position,
  frame?: { yaw: number; tilt: number; fit: (width: number, height: number) => number },
) {
  let yaw = frame?.yaw ?? 0.21,
    tilt = frame?.tilt ?? 0.24,
    zoom = 1,
    x = 0,
    y = 0
  if (prior) ({ yaw, tilt, zoom, x, y } = prior)
  let w = 0,
    h = 0,
    scale = 1
  const listeners = new AbortController()
  const { signal } = listeners
  const active = new Map<number, { x: number; y: number }>()
  function project([a, b, c]: Point3): Point3 {
    a -= center[0]
    c -= center[2]
    const u = a * Math.cos(yaw) - c * Math.sin(yaw)
    const z = a * Math.sin(yaw) + c * Math.cos(yaw)
    const v = (b - height / 2) * Math.cos(tilt) - z * Math.sin(tilt)
    return [w / 2 + u * scale * zoom + x, h / 2 - v * scale * zoom + y, z / radius]
  }
  function render() {
    draw(project, zoom)
  }
  function zoomBy(k: number, anchor?: { clientX: number; clientY: number }) {
    const next = Math.max(0.25, Math.min(12, zoom * k))
    const factor = next / zoom
    x *= factor
    y *= factor
    // Keep the thought under the pointer still while zooming in to read it.
    if (anchor) {
      const box = svg.getBoundingClientRect()
      x += (1 - factor) * (anchor.clientX - box.left - w / 2)
      y += (1 - factor) * (anchor.clientY - box.top - h / 2)
    }
    zoom = next
    render()
  }
  function reset() {
    yaw = frame?.yaw ?? 0.21
    tilt = frame?.tilt ?? 0.24
    zoom = 1
    x = y = 0
    render()
  }
  function resize() {
    w = svg.clientWidth
    h = svg.clientHeight
    scale =
      frame?.fit(w, h) ??
      Math.max(1, Math.min((w - Math.max(60, w * 0.13)) / (2 * radius), (h - 109) / (height * 1.1)))
    render()
  }
  const size = new ResizeObserver(resize)
  size.observe(svg)
  svg.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      zoomBy(Math.exp(-e.deltaY * 0.002), e)
    },
    { passive: false, signal },
  )
  svg.addEventListener(
    'pointerdown',
    (e) => {
      if (!(e.target as Element).closest('.tree-leaves > g, .tree-idea, .tree-segment, [role="button"]'))
        svg.setPointerCapture(e.pointerId)
      active.set(e.pointerId, { x: e.clientX, y: e.clientY })
    },
    { signal },
  )
  svg.addEventListener(
    'pointermove',
    (e) => {
      const p = active.get(e.pointerId)
      if (!p) return
      const dx = e.clientX - p.x,
        dy = e.clientY - p.y
      const other = [...active.values()].find((q) => q !== p)
      p.x = e.clientX
      p.y = e.clientY
      if (other) {
        const dist = Math.hypot(p.x - other.x, p.y - other.y)
        x += dx / 2
        y += dy / 2
        return zoomBy(dist / Math.max(1, Math.hypot(p.x - dx - other.x, p.y - dy - other.y)), {
          clientX: (p.x + other.x) / 2,
          clientY: (p.y + other.y) / 2,
        })
      } else if (e.shiftKey || e.buttons === 2) {
        x += dx
        y += dy
      } else {
        yaw -= dx * 0.009
        tilt = Math.min(1.43, Math.max(-1.43, tilt + dy * 0.008))
      }
      render()
    },
    { signal },
  )
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    window.addEventListener(name, (e) => active.delete(e.pointerId), { signal })
  }
  svg.addEventListener('contextmenu', (e) => e.preventDefault(), { signal })
  return {
    position: () => ({ yaw, tilt, zoom, x, y }),
    zoomBy,
    reset,
    reveal(point: Point3) {
      if (!w || !h) resize()
      if (!w || !h) return
      const [a, b] = project(point)
      if (a < 30 || b < 40 || a > w - 40 || b > h - 45) {
        x += w / 2 - a
        y += h / 2 - b
        render()
      }
    },
    dispose() {
      size.disconnect()
      listeners.abort()
    },
  }
}
