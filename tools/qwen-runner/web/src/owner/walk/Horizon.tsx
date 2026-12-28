import { memo, useLayoutEffect, useRef } from 'react'

// Static line art is rasterised once per resize. A separate layer of windborne
// points can move without repainting the thousands of terrain samples.
function landscape(canvas: HTMLCanvasElement) {
  const w = canvas.clientWidth,
    h = canvas.clientHeight
  const scale = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx || !w || !h) return
  ctx.scale(scale, scale)
  let state = 2512
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296
  const dust = (count: number, sky: boolean) => {
    for (let i = 0; i < count; i++) {
      const x = w * random(),
        y = h * (sky ? random() * 0.54 : 0.45 + 0.35 * random() ** 1.65)
      const r = random() ** 5
      ctx.fillStyle = i % 9 === 1 ? '#ffe9b0' : '#bdece7'
      ctx.globalAlpha = (sky ? 0.15 : 0.06) + r * (sky ? 0.63 : 0.36)
      ctx.beginPath()
      ctx.arc(x, y, (0.3 + r * 0.78) * (sky ? 0.83 : 1), 0, Math.PI * 2)
      ctx.fill()
      if (sky && r > 0.96) {
        ctx.fillRect(x - 2.7, y - 0.25, 5.4, 0.5)
        ctx.fillRect(x - 0.25, y - 2.7, 0.5, 5.4)
      }
    }
  }
  dust(Math.min(1650, w * h * 0.00125), true)
  // Fine elevation contours, with opposite parallax on either side of the valley.
  for (let layer = 0; layer < 3; layer++) {
    const n = [38, 54, 68][layer]
    for (let i = 0; i < n; i++) {
      const t = i / n
      ctx.beginPath()
      for (let x = -3; x <= w + 4; x += 3) {
        const u = (x / w - 0.5) * Math.max(1, (w / h) * 0.61)
        const a = u * 9 + layer * 2.7
        const rise =
          Math.sin(a + 1.9 * t) + 0.43 * Math.sin(a * 1.86 - t * 2 + layer) + 0.12 * Math.sin(a * 3.81 + t)
        const y =
          0.462 +
          0.059 * layer +
          t * (0.115 + layer * 0.085) +
          rise * (0.013 + 0.033 * Math.abs(u)) -
          (0.12 - layer * 0.042) * Math.abs(u)
        ctx.lineTo(x, y * h)
      }
      ctx.strokeStyle = layer === 1 ? '#75cfcc' : '#9ec9da'
      ctx.lineWidth = 0.6
      ctx.globalAlpha = (0.16 - 0.035 * layer) * (1 - t) ** 1.5
      ctx.stroke()
    }
  }
  dust(Math.min(4600, w * h * 0.0039), false)
}

export const Horizon = memo(function Horizon() {
  const canvas = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const node = canvas.current!
    const observer = new ResizeObserver(() => landscape(node))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return (
    <div className="walk-horizon" aria-hidden="true">
      <canvas ref={canvas} />
      <div className="walk-moon">
        <i />
      </div>
      <div className="walk-motes">
        {Array.from({ length: 26 }, (_, i) => (
          <i
            key={i}
            style={{
              left: ((i * 17.27) % 100) + '%',
              top: 38 + ((i * 37.2) % 39) + '%',
              animationDelay: -(i * 0.91) + 's',
              animationDuration: 8 + (i % 7) + 's',
            }}
          />
        ))}
      </div>
    </div>
  )
})
