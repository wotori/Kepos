import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { useArtStream } from './useArtStream'

// The transparent tail reserves the complete paragraph, so measuring the card
// does not depend on how many letters the typewriter has revealed.
export function useCardReading(flow: ReturnType<typeof useArtStream>, reading: boolean, reduced: boolean) {
  const { card, playing, progress, duration, revealed, paused, pauseReading } = flow
  const viewport = useRef<HTMLDivElement>(null)
  const typed = useRef<HTMLSpanElement>(null)
  const [crowded, expand] = useState<typeof card>()
  const letters = useMemo(() => Array.from(card?.body ?? ''), [card])
  const long = letters.length > 220 || (card?.title.length ?? 0) > 38
  const page = !!card && (long || crowded === card)
  const animated = !reading && !reduced && !revealed && !paused
  const count = animated
    ? Math.min(letters.length, Math.floor(progress * duration * (page ? 26 : 34)))
    : letters.length
  const showActions = count === letters.length && progress >= 0.8
  const lastTarget = useRef(0)

  useLayoutEffect(() => {
    const box = viewport.current!
    box.scrollTop = 0
    lastTarget.current = 0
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

  useLayoutEffect(() => {
    const box = viewport.current!
    if (!card || !animated || !playing || !count || !typed.current || box.scrollHeight <= box.clientHeight)
      return
    const height = box.clientHeight
    const bottom =
      typed.current.getBoundingClientRect().bottom - box.getBoundingClientRect().top + box.scrollTop
    // Follow by line, then allow time for the last line before showing actions.
    const target = showActions
      ? box.scrollHeight - height
      : Math.min(box.scrollHeight - height, bottom - height * 0.77)
    if (target > lastTarget.current + 2) {
      lastTarget.current = target
      box.scrollTo({ top: target, behavior: 'smooth' })
    }
  }, [card, animated, playing, count, showActions, page])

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
    typed,
    page,
    takeOver,
    scrollKey,
    shown: letters.slice(0, count).join(''),
    tail: letters.slice(count).join(''),
  }
}
