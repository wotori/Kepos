import { tr } from '../i18n'
import { useLayoutEffect, useRef } from 'react'

type Point = { x: number; y: number }
const key = 'kepos.selection.dock.v1'
const bound = (n: number) => Math.min(1, Math.max(0, n))

function read(): Point | undefined {
  try {
    const p = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Number.isFinite(p?.x) && Number.isFinite(p?.y)) return { x: bound(p.x), y: bound(p.y) }
  } catch {
    // The toolbar is usable even with disabled or full storage.
  }
}

// The system selection toolbar has no DOM bounds. On phones use the opposite
// edge, then respect the reader's preferred position in the visible viewport.
export function SelectionHandle({ rect }: { rect: DOMRect }) {
  const grip = useRef<HTMLButtonElement>(null)
  // Scrolling and native selection changes publish new DOMRects even during
  // a drag. Update the anchor without dropping the active pointer capture.
  const quote = useRef(rect)
  const reposition = useRef<() => void>(undefined)
  useLayoutEffect(() => {
    quote.current = rect
    reposition.current?.()
  }, [rect])
  useLayoutEffect(() => {
    const handle = grip.current!
    const host = handle.parentElement!
    const viewport = window.visualViewport
    let position = read()
    let drag: { id: number; dx: number; dy: number } | undefined
    function layout(point?: Point) {
      const rect = quote.current
      const { width, height } = host.getBoundingClientRect()
      const x = viewport?.offsetLeft ?? 0
      const y = viewport?.offsetTop ?? 0
      const w = viewport?.width ?? innerWidth
      const h = viewport?.height ?? innerHeight
      if (!handle.offsetWidth) {
        const left = rect.left + (rect.width - width) / 2
        const top = rect.top > height + 11 ? rect.top - height - 6 : rect.bottom + 6
        host.style.left = Math.max(5, Math.min(innerWidth - width - 5, left)) + 'px'
        host.style.top = Math.max(5, Math.min(innerHeight - height - 5, top)) + 'px'
        return
      }
      const style = getComputedStyle(host)
      const inset = (edge: string) => parseFloat(style.getPropertyValue('--dock-' + edge)) || 0
      const left = x + 6 + inset('left')
      const top = y + 12 + inset('top')
      const dx = Math.max(0, w - width - 12 - inset('left') - inset('right'))
      const dy = Math.max(0, h - height - 24 - inset('top') - inset('bottom'))
      if (point)
        position = { x: dx ? bound((point.x - left) / dx) : 0.5, y: dy ? bound((point.y - top) / dy) : 1 }
      const fallback = rect.bottom > top + dy - 80 && rect.top > top + height + 90 ? 0 : 1
      host.style.left = Math.round(left + (position?.x ?? 0.5) * dx) + 'px'
      host.style.top = Math.round(top + (position?.y ?? fallback) * dy) + 'px'
    }
    function save() {
      try {
        if (position) localStorage.setItem(key, JSON.stringify(position))
        else localStorage.removeItem(key)
      } catch {
        // Keep the new position for this selection.
      }
    }
    function down(e: PointerEvent) {
      if (!e.isPrimary || e.button !== 0) return
      e.preventDefault()
      const bounds = host.getBoundingClientRect()
      drag = { id: e.pointerId, dx: e.clientX - bounds.left, dy: e.clientY - bounds.top }
      handle.setPointerCapture(e.pointerId)
    }
    function move(e: PointerEvent) {
      if (drag?.id === e.pointerId) layout({ x: e.clientX - drag.dx, y: e.clientY - drag.dy })
    }
    function finish(e: PointerEvent) {
      if (drag?.id !== e.pointerId) return
      drag = undefined
      save()
    }
    function reset() {
      position = undefined
      save()
      layout()
    }
    function keyboard(e: KeyboardEvent) {
      if (e.key === 'Home') return reset()
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
      e.preventDefault()
      const bounds = host.getBoundingClientRect()
      layout({
        x: bounds.left + (e.key === 'ArrowRight' ? 24 : e.key === 'ArrowLeft' ? -24 : 0),
        y: bounds.top + (e.key === 'ArrowDown' ? 24 : e.key === 'ArrowUp' ? -24 : 0),
      })
      save()
    }
    const resize = () => layout()
    reposition.current = resize
    const observer = new ResizeObserver(resize)
    observer.observe(host)
    handle.addEventListener('pointerdown', down)
    handle.addEventListener('pointermove', move)
    handle.addEventListener('lostpointercapture', finish)
    handle.addEventListener('dblclick', reset)
    handle.addEventListener('keydown', keyboard)
    viewport?.addEventListener('resize', resize)
    viewport?.addEventListener('scroll', resize)
    window.addEventListener('resize', resize)
    layout()
    return () => {
      reposition.current = undefined
      observer.disconnect()
      handle.removeEventListener('pointerdown', down)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('lostpointercapture', finish)
      handle.removeEventListener('dblclick', reset)
      handle.removeEventListener('keydown', keyboard)
      viewport?.removeEventListener('resize', resize)
      viewport?.removeEventListener('scroll', resize)
      window.removeEventListener('resize', resize)
    }
  }, [])
  return (
    <button
      ref={grip}
      type="button"
      className="selection-handle"
      aria-label={tr('Переместить панель')}
      title={tr('Перетащите панель. Двойное нажатие вернёт её на место.')}
    >
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 2v20M2 12h20M8 6l4-4 4 4m0 12-4 4-4-4M6 8l-4 4 4 4m12 0 4-4-4-4" />
      </svg>
    </button>
  )
}
