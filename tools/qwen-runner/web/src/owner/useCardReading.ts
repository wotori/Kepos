import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { useArtStream } from './useArtStream'

// The transparent tail reserves the complete paragraph, so measuring the card
// does not depend on how many letters the typewriter has revealed.
export function useCardReading(flow: ReturnType<typeof useArtStream>, reading: boolean, reduced: boolean) {
  const { card, playing, waiting, progress, duration, revealed, paused, pauseReading } = flow
  const viewport = useRef<HTMLDivElement>(null)
  const [crowded, expand] = useState<typeof card>()
  const letters = useMemo(() => Array.from(card?.body ?? ''), [card])
  const long = letters.length > 220 || (card?.title.length ?? 0) > 38
  const page = !!card && (long || crowded === card)
  const animated = !reading && !reduced && !revealed && !paused
  const count = animated
    ? Math.min(letters.length, Math.floor(progress * duration * (page ? 26 : 34)))
    : letters.length
  const start = useRef({ progress: 0, top: 0 })

  useLayoutEffect(() => {
    const box = viewport.current!
    box.scrollTop = 0
    start.current = { progress: 0, top: 0 }
    expand(undefined)
    if (!card || long || reading) return
    const reset = () => expand(undefined)
    window.addEventListener('resize', reset)
    return () => window.removeEventListener('resize', reset)
  }, [card, long, reading])

  // Check real line breaks, including late fonts and the editable question.
  // Once expanded, only retry the split on resize or when changing cards.
  useLayoutEffect(() => {
    if (!card || page || reading) return
    const box = viewport.current!
    const article = box.querySelector('article')!
    const title = article.querySelector('h3')!
    const measure = () => {
      // Phones start in text mode. Honour an explicit ASCII choice on
      // short pieces, where the illustration stacks above the text.
      if (!box.clientHeight || matchMedia('(max-width: 740px)').matches) return
      const lines = title.offsetHeight / parseFloat(getComputedStyle(title).lineHeight)
      if (lines > 2.1 || box.scrollHeight > box.clientHeight + 2) expand(card)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    observer.observe(article)
    return () => observer.disconnect()
  }, [card, page, reading])

  // Prefer the largest readable setting that fits the entire card, including
  // its source and actions. Never shrink beyond the compact style.
  useLayoutEffect(() => {
    const box = viewport.current!
    if (!card || !(page || reading)) return
    const article = box.querySelector('article')!
    const fit = () => {
      if (!box.clientHeight) return
      delete box.dataset.fit
      for (const size of ['snug', 'compact']) {
        if (box.scrollHeight <= box.clientHeight) break
        box.dataset.fit = size
      }
      box.toggleAttribute('data-overflow', box.scrollHeight > box.clientHeight)
    }
    fit()
    // Re-measure after font loading, resizing or changes to the question.
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(fit)
    })
    observer.observe(box)
    observer.observe(article)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      delete box.dataset.fit
      delete box.dataset.overflow
    }
  }, [card, page, reading])

  useLayoutEffect(() => {
    // When resuming after a manual scroll, start from the reader's position.
    if (playing) start.current.top = viewport.current!.scrollTop
  }, [playing])

  // Leave the heading still at first, then glide to the actions with a
  // reading pause at the end. Use the same clock as the progress bar so a
  // background tab, paused card or slow model never scrolls ahead.
  useLayoutEffect(() => {
    const box = viewport.current!
    if (!card || reduced || !playing || waiting) {
      start.current = { progress, top: box.scrollTop }
      return
    }
    const distance = box.scrollHeight - box.clientHeight
    if (distance <= 0) return
    const from = start.current
    const begin = Math.max(0.1, from.progress)
    if (progress <= begin || begin >= 0.82) return
    const t = Math.min(1, (progress - begin) / (0.82 - begin))
    const target = from.top + (distance - from.top) * t * t * (3 - 2 * t)
    const top = box.scrollTop
    if (target - top < 0.5) return
    const now = performance.now()
    let frame = 0
    function step(time: number) {
      const fraction = Math.min(1, Math.max(0, time - now) / 80)
      box.scrollTop = top + (target - top) * fraction
      if (fraction < 1) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [card, playing, waiting, progress, reduced, page, reading])

  function takeOver() {
    const box = viewport.current!
    if (!card || paused || box.scrollHeight <= box.clientHeight) return
    box.scrollTo({ top: box.scrollTop, behavior: 'instant' })
    pauseReading()
  }
  function scrollKey(key: string) {
    const box = viewport.current!
    if (!['PageDown', 'PageUp', 'Home', 'End'].includes(key) || box.scrollHeight <= box.clientHeight)
      return false
    takeOver()
    const step = box.clientHeight * 0.8
    box.scrollTop =
      key === 'Home'
        ? 0
        : key === 'End'
          ? box.scrollHeight
          : box.scrollTop + (key === 'PageDown' ? step : -step)
    return true
  }
  return {
    viewport,
    page,
    takeOver,
    scrollKey,
    shown: letters.slice(0, count).join(''),
    tail: letters.slice(count).join(''),
  }
}
