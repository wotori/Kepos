import { useEffect, useRef } from 'react'

const { sin, cos, PI } = Math
const tau = PI * 2

// Radius, position angle, inclination. Give each voice a silhouette that
// remains identifiable in monochrome and when motion is disabled.
const orbits = [
  [
    [0.94, 0, 1.25],
    [0.92, PI / 3, 1.25],
    [0.93, -PI / 3, 1.25],
  ],
  [
    [0.97, -0.5, 1.36],
    [0.82, -0.51, 1.22],
    [0.8, 0.98, 1.14],
  ],
  [
    [0.94, 0.76, 1.2],
    [0.94, -0.76, 1.2],
    [0.7, 0.12, 0.48],
  ],
  [
    [0.95, 1.59, 1.31],
    [0.87, 0.02, 1.35],
    [0.71, -0.03, 1.08],
    [0.7, 1.51, 1.1],
  ],
]

// A small equal-area sampling of a sphere. The bright bands move along the
// surface like the plasma filaments in devos/reactor.py.
const shell = Array.from({ length: 720 }, (_, i) => {
  const y = 1 - (i + 0.5) / 360
  const r = Math.sqrt(1 - y * y)
  const angle = i * PI * (3 - Math.sqrt(5))
  return { x: r * cos(angle), y, z: r * sin(angle), phase: angle * 5 + 1.6 * sin(y * 5) }
})

function paint(ctx: CanvasRenderingContext2D, color: string, index: number, active: boolean, t: number) {
  const { width, height } = ctx.canvas
  const scale = Math.min(width, height) * 0.46
  const pixel = 1 / scale
  const light = active ? 1 : 0.55
  ctx.resetTransform()
  ctx.clearRect(0, 0, width, height)
  ctx.setTransform(scale, 0, 0, scale, width / 2, height / 2)
  ctx.lineCap = 'round'
  ctx.strokeStyle = color
  function glow(x: number, y: number, r: number, intensity: number) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, color)
    g.addColorStop(1, 'transparent')
    ctx.fillStyle = g
    ctx.globalAlpha = light * intensity
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r)
  }

  // Draw the far semicircles first. Each orbit is a tilted circle with its
  // own angular velocity, viewed through a fixed perspective camera.
  function rings(front: boolean) {
    orbits[index % orbits.length].forEach(([radius, roll, tilt], i) => {
      const angle = roll + t * 0.16 + sin(t * 0.32 + i) * 0.07
      const pitch = tilt + 0.12 * sin(t * 0.55 + i * 2.15)
      const c = cos(angle),
        s = sin(angle),
        a = cos(pitch),
        b = sin(pitch)
      function project(u: number) {
        const z = radius * b * sin(u)
        const r = radius / (1 - 0.18 * z)
        const x = cos(u) * r,
          y = sin(u) * r * a
        return { x: x * c - y * s, y: x * s + y * c, z, near: z >= 0 }
      }
      ctx.lineWidth = Math.max(0.009, pixel)
      ctx.globalAlpha = light * (front ? 0.63 : 0.32)
      ctx.beginPath()
      for (let j = 0; j <= 56; j++) {
        const p = project(PI * ((front ? 0 : 1) + j / 56))
        ctx.lineTo(p.x, p.y)
      }
      ctx.stroke()

      const head = t * (1.55 + i * 0.19) + index * 0.87 + i * 2.87 + 0.34
      ctx.fillStyle = color
      for (let j = 1; j <= 24; j++) {
        const p = project(head - j * 0.048)
        if (p.near !== front) continue
        const k = 1 - j / 25
        const size = Math.max(pixel, 0.021 * k)
        ctx.globalAlpha = light * k * (front ? 1 : 0.65)
        ctx.fillRect(p.x - size / 2, p.y - size / 2, size, size)
      }
      const p = project(head)
      if (p.near !== front) return
      const size = Math.max(1.6 * pixel, 0.026 * (1 + 0.34 * p.z))
      glow(p.x, p.y, 4 * size, front ? 0.36 : 0.19)
      ctx.globalAlpha = light * (front ? 1 : 0.78)
      ctx.fillStyle = active && front ? '#fff' : color
      ctx.beginPath()
      ctx.arc(p.x, p.y, size, 0, tau)
      ctx.fill()
    })
  }
  rings(false)
  const radius = 0.28 + 0.014 * sin(t * 2.2)
  glow(0, 0, radius * 2.1, active ? 0.24 : 0.1)
  ctx.beginPath()
  ctx.arc(0, 0, radius, 0, tau)
  ctx.fillStyle = '#000'
  ctx.globalAlpha = 1
  ctx.fill()
  ctx.globalAlpha = light * 0.64
  ctx.stroke()
  glow(-0.02, -0.02, radius * 0.95, 0.35)
  ctx.fillStyle = color
  const spin = t * 0.64 + index
  const c = cos(spin),
    s = sin(spin)
  const dot = Math.max(pixel, 0.019)
  for (const p of shell) {
    const z = p.z * c - p.x * s
    if (z < 0) continue
    const x = p.x * c + p.z * s
    const band = cos(p.phase - t * 1.6)
    ctx.globalAlpha = light * (0.2 + 0.38 * (1 - z) + 0.4 * band * band)
    ctx.fillRect(x * radius - dot / 2, p.y * radius - dot / 2, dot, dot)
  }
  rings(true)
}

type Props = { index: number; color: string; active: boolean }
export function DialogueReactor({ index, color, active }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const time = useRef(0)
  useEffect(() => {
    const node = canvas.current!
    const ctx = node.getContext('2d')
    if (!ctx) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let timer: number | undefined
    const refresh = () => {
      window.clearInterval(timer)
      if (document.hidden || !node.clientWidth || !node.clientHeight) return
      const ratio = Math.min(2, window.devicePixelRatio || 1)
      node.width = Math.min(512, Math.round(node.clientWidth * ratio))
      node.height = Math.min(512, Math.round(node.clientHeight * ratio))
      paint(ctx, color, index, active, time.current)
      if (!active || reduced.matches) return
      let then = performance.now()
      timer = window.setInterval(() => {
        const now = performance.now()
        time.current += Math.min(now - then, 100) * 0.001
        then = now
        paint(ctx, color, index, true, time.current)
      }, 1000 / 24)
    }
    const observer = new ResizeObserver(refresh)
    observer.observe(node)
    reduced.addEventListener('change', refresh)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      window.clearInterval(timer)
      observer.disconnect()
      reduced.removeEventListener('change', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [active, color, index])
  return <canvas className="dialogue-reactor" aria-hidden ref={canvas} />
}
