import { useEffect, useRef } from 'react'

const { sin, cos, PI } = Math
const tau = 2 * PI
// Curves sampled once per subject, then rotated as a cloud of glyphs.
// A depth buffer keeps the nearest surface legible where strands cross.
function surface(kind: number) {
  const points: number[] = []
  for (let i = 0; i < 38; i++) {
    const v = (tau * i) / 38
    for (let j = 0; j < 196; j++) {
      const u = (tau * j) / 196
      let r = 0.67 + 0.24 * cos(v),
        a = u,
        z = 0.24 * sin(v)
      switch (kind) {
        case 0: // trefoil
          a = 2 * u
          r = 0.64 + 0.24 * cos(3 * u) + 0.115 * cos(v)
          z = 0.33 * sin(3 * u) + 0.115 * sin(v)
          break
        case 1:
          z += 0.31 * sin(3 * u)
          r += 0.08 * sin(6 * u + v)
          break
        case 2: {
          const t = (PI * (i + 0.5)) / 38
          r = 0.92 * sin(t)
          z = 0.92 * cos(t)
          a += t * 2
          r *= 0.96 + 0.04 * cos(9 * u)
          break
        }
        case 3:
          r = 0.62 + 0.28 * cos(v) + 0.1 * cos(5 * u)
          z = 0.27 * sin(v) + 0.23 * sin(5 * u + v)
          break
        case 4:
          r = 0.63 + 0.29 * cos(v + 2 * u)
          z = 0.27 * sin(v - 2 * u) + 0.13 * cos(4 * u)
          break
        default:
          a = 3 * u
          r = 0.64 + 0.25 * cos(2 * u) + 0.085 * cos(v)
          z = 0.32 * sin(2 * u) + 0.085 * sin(v)
      }
      points.push(r * cos(a), r * sin(a), z)
    }
  }
  return points
}

export function ArtFigure({ kind, color, playing }: { kind: number; color: string; playing: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const fallback = useRef<HTMLDivElement>(null)
  const time = useRef(0)
  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')
    const text = fallback.current!
    let lost = ctx?.isContextLost?.() ?? false
    const points = surface(kind)
    let timer: number | undefined
    let prev = performance.now()
    const frame = () => {
      const now = performance.now()
      if (playing) time.current += Math.min(now - prev, 100) * 0.001
      prev = now
      const t = time.current
      const w = canvas.clientWidth,
        h = canvas.clientHeight
      if (!w || !h) return
      const size = Math.min(w, h)
      const dx = Math.max(3.2, size / 108),
        dy = dx * 1.52
      const cols = Math.floor(w / dx),
        rows = Math.floor(h / dy)
      const cells = new Float32Array(cols * rows)
      const tilt = 0.75 + sin(0.39 * t) * 0.46,
        turn = t * 0.18 + 0.4
      const c = cos(turn),
        s = sin(turn),
        b = cos(tilt),
        d = sin(tilt)
      for (let i = 0; i < points.length; i += 3) {
        const x = points[i] * c - points[i + 1] * s
        const y = points[i] * s + points[i + 1] * c
        const z = points[i + 2]
        const depth = y * d + z * b
        const zoom = (size * 0.444) / (1 - depth * 0.15)
        const col = Math.floor(cols / 2 + (x * zoom) / dx)
        const row = Math.floor(rows / 2 + ((y * b - z * d) * zoom) / dy)
        if (col < 0 || row < 0 || col >= cols || row >= rows) continue
        const cell = row * cols + col
        cells[cell] = Math.max(cells[cell], 0.53 + 0.47 * depth)
      }
      const glyphs = '..:--=+*x%#@'
      const glyph = (v: number) => glyphs[Math.min(glyphs.length - 1, Math.floor(v * glyphs.length))]
      if (!ctx || lost) {
        // Reuse the depth buffer even if the browser cannot allocate a drawing surface.
        let lines = ''
        cells.forEach((v, i) => {
          if (i && i % cols === 0) lines += '\n'
          lines += v ? glyph(v) : ' '
        })
        text.style.font = dx * 1.65 + 'px/' + dy + 'px monospace'
        text.style.color = color
        text.textContent = lines
        return
      }
      ctx.clearRect(0, 0, w, h)
      ctx.fillStyle = color
      ctx.font = dx * 1.73 + 'px monospace'
      ctx.textBaseline = 'middle'
      cells.forEach((v, i) => {
        if (!v) return
        ctx.globalAlpha = Math.min(1, 0.17 + v)
        ctx.fillText(glyph(v), (i % cols) * dx, (Math.floor(i / cols) + 0.5) * dy)
      })
    }
    const resize = () => {
      const ratio = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = canvas.clientWidth * ratio
      canvas.height = canvas.clientHeight * ratio
      ctx?.scale(ratio, ratio)
      frame()
    }
    const lose = () => {
      lost = true
      frame()
    }
    const restore = () => {
      lost = false
      text.textContent = ''
      resize()
    }
    canvas.addEventListener('contextlost', lose)
    canvas.addEventListener('contextrestored', restore)
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    resize()
    if (playing) timer = window.setInterval(frame, 60)
    return () => {
      clearInterval(timer)
      observer.disconnect()
      canvas.removeEventListener('contextlost', lose)
      canvas.removeEventListener('contextrestored', restore)
    }
  }, [kind, color, playing])
  return (
    <>
      <canvas aria-hidden ref={ref} />
      <div className="art-glyphs" aria-hidden ref={fallback} />
    </>
  )
}
