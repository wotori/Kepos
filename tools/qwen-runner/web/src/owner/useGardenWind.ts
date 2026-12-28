import { useLayoutEffect, useState } from 'react'

type Paint = (seconds?: number) => void

// Share a single animation clock across both views. Do not update React
// state, rebuild the camera, or animate trees outside the scroll viewport.
function clock() {
  const paints = new Map<Element, Paint>()
  const visible = new Set<Element>()
  let observer: IntersectionObserver | undefined
  let frame = 0,
    last = 0,
    seconds: number | undefined
  function tick(now: number) {
    frame = 0
    if (!visible.size) return
    if (now - last >= 1000 / 30 - 1) {
      seconds = now / 1000
      for (const el of visible) paints.get(el)?.(seconds)
      last = now
    }
    frame = requestAnimationFrame(tick)
  }
  return {
    get time() {
      return seconds
    },
    watch(el: Element, paint: Paint) {
      paints.set(el, paint)
      observer?.observe(el)
      return () => {
        observer?.unobserve(el)
        paints.delete(el)
        visible.delete(el)
      }
    },
    start() {
      observer = new IntersectionObserver((entries, source) => {
        if (observer !== source) return
        for (const entry of entries) {
          const { target } = entry
          if (entry.isIntersecting && paints.has(target)) visible.add(target)
          else visible.delete(target)
        }
        if (visible.size && !frame) frame = requestAnimationFrame(tick)
      })
      for (const el of paints.keys()) observer.observe(el)
      return () => {
        observer?.disconnect()
        observer = undefined
        cancelAnimationFrame(frame)
        frame = 0
        seconds = undefined
        visible.clear()
        for (const paint of paints.values()) paint()
      }
    },
  }
}
export type WindClock = ReturnType<typeof clock>
const key = 'kepos.garden.wind'
const reduce = '(prefers-reduced-motion: reduce)'
function preferred() {
  if (matchMedia(reduce).matches) return false
  try {
    return localStorage.getItem(key) !== 'off'
  } catch {
    return true
  }
}

export function useWindClock(enabled: boolean) {
  const [wind] = useState(clock)
  useLayoutEffect(() => {
    if (enabled) return wind.start()
  }, [enabled, wind])
  return wind
}

export function useGardenWind(paused = false) {
  const [enabled, setEnabled] = useState(preferred)
  const wind = useWindClock(enabled && !paused)
  useLayoutEffect(() => {
    const media = matchMedia(reduce)
    const update = () => setEnabled(preferred())
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  function toggle() {
    setEnabled(!enabled)
    try {
      localStorage.setItem(key, enabled ? 'off' : 'on')
    } catch {
      /* Private browsing can deny storage. */
    }
  }
  return { wind, enabled, toggle }
}
