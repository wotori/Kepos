import { useLayoutEffect, useRef, type RefObject } from 'react'
import { bookmarkPath, readBookmark } from '../../../client/links.mjs'
import type { Conversation } from '../api/owner'
import type { Navigation } from './Feed'

// One cursor per personal computer, scoped by the authenticated launcher.
// No credential, transcript, selection text or draft belongs in storage.
type Position = { at: string; side: 'question' | 'answer'; offset: number }
type Cursor = { path: string; reading: boolean; position?: Position }

const storageKey = (key: string) => 'kepos.ekza.cursor.v1.' + key

export function restoreCursor(key?: string): Cursor | undefined {
  if (!key) return
  try {
    const cursor = JSON.parse(localStorage.getItem(storageKey(key)) ?? 'null')
    if (typeof cursor?.path !== 'string' || !cursor.path.startsWith('/?chat=')) return
    const target = readBookmark(cursor.path.slice(1))
    if (!target || target.turn) return
    // An explicit link to any other branch or a particular message wins.
    if (location.search && bookmarkPath(target) !== '/' + location.search) return
    const p = cursor.position
    return {
      path: bookmarkPath(target),
      reading: cursor.reading === true,
      position:
        p &&
        typeof p.at === 'string' &&
        /^[a-zA-Z0-9_-]{1,64}$/.test(p.at) &&
        (p.side === 'answer' || p.side === 'question') &&
        Number.isFinite(p.offset)
          ? p
          : undefined,
    }
  } catch {
    return
  }
}

// A message plus a pixel offset survives pagination and new replies. Absence
// of a position means the reader was following the latest answer.
function position(feed: HTMLElement): Position | undefined {
  if (feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 1 && !feed.querySelector('#later')) return
  const top = feed.getBoundingClientRect().top
  for (const article of feed.querySelectorAll('article[data-index]')) {
    const rect = article.getBoundingClientRect()
    if (rect.bottom <= top) continue
    const { at, side } = article.querySelector<HTMLElement>('.content')?.dataset ?? {}
    if (at && at !== 'pending' && at !== 'unsaved' && (side === 'answer' || side === 'question'))
      return { at, side, offset: rect.top - top }
  }
}

export function useMobileResume(
  key: string | undefined,
  initial: Cursor | undefined,
  { id, branch }: Conversation,
  revision: number,
  navigation: RefObject<Navigation | null>,
) {
  const pending = useRef(initial)
  const path = bookmarkPath({ id, branch })
  const reading = pending.current?.path === path && pending.current.reading
  useLayoutEffect(() => {
    if (!key) return
    const name = storageKey(key)
    if (!id) {
      // The first render precedes the asynchronous bookmark lookup.
      if (!pending.current && !location.search) {
        try {
          localStorage.removeItem(name)
        } catch {
          /* Storage is optional. */
        }
      }
      return
    }
    const resume = pending.current?.path === path ? pending.current : undefined
    pending.current = undefined
    const feed = document.getElementById('feed')!
    let timer: number | undefined
    function save() {
      clearTimeout(timer)
      if (!feed.isConnected || !feed.clientHeight) return
      const cursor: Cursor = {
        path,
        reading: document.body.classList.contains('reading'),
        position: position(feed),
      }
      try {
        localStorage.setItem(name, JSON.stringify(cursor))
      } catch {
        /* Storage is optional. */
      }
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = window.setTimeout(save, 180)
    }
    const frame = requestAnimationFrame(() => {
      const p = resume?.position
      if (p) {
        navigation.current?.goTo(p.at, p.side)
        const article = feed
          .querySelector('.content[data-at="' + CSS.escape(p.at) + '"][data-side="' + p.side + '"]')
          ?.closest('article')
        if (article)
          feed.scrollTop += article.getBoundingClientRect().top - feed.getBoundingClientRect().top - p.offset
      }
      save()
    })
    feed.addEventListener('scroll', schedule)
    document.addEventListener('visibilitychange', save)
    window.addEventListener('pagehide', save)
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] })
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
      observer.disconnect()
      feed.removeEventListener('scroll', schedule)
      document.removeEventListener('visibilitychange', save)
      window.removeEventListener('pagehide', save)
    }
  }, [key, id, path, revision, navigation])
  return reading
}
