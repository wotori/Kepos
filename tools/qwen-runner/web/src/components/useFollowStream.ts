import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { Answer } from '../state/answer'

// Compare with the previous end, before a new line wrapped. Keep the last
// measurement through completion, which can add a final chunk and controls.
export function useFollowStream(feed: RefObject<HTMLElement | null>, stream?: Answer) {
  const end = useRef<number | null>(null)
  useLayoutEffect(() => {
    const host = feed.current
    if (!host) return
    const follow = () => {
      const pinned = end.current !== null && end.current - host.scrollTop <= 2
      const selection = window.getSelection()
      const reading = selection && !selection.isCollapsed && host.contains(selection.anchorNode)
      end.current = host.scrollHeight - host.clientHeight
      if (pinned && !reading && host.scrollTop < end.current) host.scrollTop = end.current
    }
    follow()
    const messages = stream && host.querySelector('#messages, article.answer:last-child')
    if (!messages) {
      end.current = null
      return
    }
    const observer = new ResizeObserver(follow)
    observer.observe(messages)
    observer.observe(host)
    return () => observer.disconnect()
  }, [feed, stream])
}
