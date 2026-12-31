import { useLayoutEffect, useRef, useState } from 'react'

// A modal dialog itself cannot enter fullscreen. Keep the player mounted in
// a stable child and use the same reading layout if the browser denies it.
export function useArtFullscreen() {
  const frame = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState(false)
  const wanted = useRef(false)

  function toggle() {
    const node = frame.current
    if (!node) return
    wanted.current = !wanted.current
    setFocused(wanted.current)
    node.querySelector<HTMLElement>('.art-player')?.focus({ preventScroll: true })
    if (wanted.current) {
      if (!document.fullscreenElement) void node.requestFullscreen?.().catch(() => {})
    } else if (document.fullscreenElement === node) {
      void document.exitFullscreen().catch(() => {})
    }
  }

  useLayoutEffect(() => {
    function sync() {
      if (frame.current && document.fullscreenElement === frame.current) {
        // The user may already have left while the request was pending.
        if (!wanted.current) void document.exitFullscreen().catch(() => {})
      } else if (wanted.current) {
        wanted.current = false
        setFocused(false)
      }
    }
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])

  return { frame, focused, toggle }
}
