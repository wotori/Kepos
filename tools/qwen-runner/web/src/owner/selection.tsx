import { markerLabels } from '../../../kepos/markers.mjs'
import { useEffect, useLayoutEffect, useState } from 'react'
import type { Anchor } from '../api/owner'
import type { Actions } from './Editor'

export function contentFor(feed: HTMLElement, { at, side }: Anchor) {
  return feed.querySelector<HTMLElement>(
    '.content[data-at="' + CSS.escape(at) + '"][data-side="' + side + '"]',
  )
}
export function anchorRange(host: HTMLElement, { start, quote }: Anchor) {
  const text = host.textContent
  if (!text.startsWith(quote, start)) start = text.indexOf(quote)
  // Model citations refer to the saved Markdown; the feed shows rendered text.
  if (start < 0) {
    quote = quote
      .replace(/(\*\*|__|`{1,3})/g, '')
      .replace(/^#{1,6}\s+/gm, '')
      .trim()
    if (!quote) return
    start = text.indexOf(quote)
    if (start < 0) return
  }
  const end = start + quote.length
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0,
    node
  while ((node = walker.nextNode())) {
    const length = node.textContent?.length ?? 0
    if (offset <= start && start < offset + length) range.setStart(node, start - offset)
    if (end <= offset + length) {
      range.setEnd(node, end - offset)
      return range
    }
    offset += length
  }
}
function readSelection(feed: HTMLElement) {
  const selection = getSelection()
  if (!selection?.rangeCount || selection.isCollapsed || document.querySelector('dialog[open]')) return
  const range = selection.getRangeAt(0)
  const host = range.startContainer.parentElement?.closest<HTMLElement>('.content')
  if (!host || !feed.contains(host) || !host.contains(range.endContainer)) return
  const { at, side } = host.dataset
  if (!at || at === 'unsaved' || (side !== 'answer' && side !== 'question')) return
  const raw = range.cloneContents().textContent ?? '',
    quote = raw.trim()
  if (!quote) return
  const before = document.createRange()
  before.selectNodeContents(host)
  before.setEnd(range.startContainer, range.startOffset)
  const start = (before.cloneContents().textContent?.length ?? 0) + raw.indexOf(quote)
  const anchor: Anchor = { at, side, start, quote: quote.slice(0, 2000) }
  const rect = range.getBoundingClientRect()
  const viewport = feed.getBoundingClientRect()
  if (rect.bottom < viewport.top || rect.top > viewport.bottom) return
  return {
    palette: false,
    anchor,
    host,
    trimmed: quote,
    style: {
      top: Math.max(5, Math.min(innerHeight - 52, rect.top > 60 ? rect.top - 52 : rect.bottom + 6)),
      left: Math.max(
        5,
        Math.min(innerWidth - 295, Math.max(viewport.left + 5, rect.left + rect.width / 2 - 130)),
      ),
    },
  }
}
export function SelectionMenu({
  feed,
  actions,
}: {
  feed: React.RefObject<HTMLElement | null>
  actions: Actions
}) {
  const [selection, set] = useState<ReturnType<typeof readSelection>>()
  useEffect(() => {
    const host = feed.current!
    const select = () => {
      const next = readSelection(host)
      set((current) => {
        if (
          current?.palette &&
          next?.host === current.host &&
          next.anchor.start === current.anchor.start &&
          next.trimmed === current.trimmed
        )
          return { ...next, palette: true }
        return next
      })
    }
    // A diagram resolving below the selection may change scrollTop even
    // between pointer events. Keep both menus anchored to the visible quote.
    const reposition = () => {
      const selection = getSelection()
      if (selection?.anchorNode && host.contains(selection.anchorNode)) select()
      else set(undefined)
    }
    document.addEventListener('selectionchange', select)
    host.addEventListener('scroll', reposition)
    return () => {
      document.removeEventListener('selectionchange', select)
      host.removeEventListener('scroll', reposition)
    }
  }, [feed])
  // Finalizing a streamed block can replace its text nodes. Keep the exact
  // selected occurrence through that commit, including a whole growing span.
  useLayoutEffect(() => {
    if (selection?.anchor.at !== 'pending') return
    const { host, anchor, trimmed } = selection
    const observer = new MutationObserver(() => {
      const current = getSelection()
      if (!current?.rangeCount || !host.contains(current.anchorNode) || !host.contains(current.focusNode))
        return
      if (!current.isCollapsed && current.getRangeAt(0).cloneContents().textContent?.trim() === trimmed)
        return
      const restored = anchorRange(host, { ...anchor, quote: trimmed })
      if (restored) {
        current.removeAllRanges()
        current.addRange(restored)
      }
    })
    observer.observe(host, { childList: true, characterData: true, subtree: true })
    return () => observer.disconnect()
  }, [selection])
  if (!selection) return null
  function apply(action: (anchor: Anchor) => void) {
    set(undefined)
    const at = selection?.host.dataset.at
    if (at && at !== 'unsaved' && selection?.host.isConnected) action({ ...selection.anchor, at })
  }
  return (
    <div id="selection" style={selection.style} onMouseDown={(event) => event.preventDefault()}>
      {selection.palette ? (
        <>
          <button onClick={() => set({ ...selection, palette: false })}>‹ Цвет мысли</button>
          {(['blue', 'mint', 'rose'] as const).map((marker) => (
            <button
              key={marker}
              data-marker={marker}
              aria-label={markerLabels[marker]}
              title={'Выделить и добавить на дерево · ' + markerLabels[marker]}
              onClick={() => apply((anchor) => actions.remember(anchor, marker))}
            >
              <i aria-hidden />
            </button>
          ))}
        </>
      ) : (
        <>
          <button
            id="remember"
            data-marker="blue"
            title="Выделить цитату и добавить её на дерево без комментария"
            onClick={() => apply(actions.remember)}
          >
            <i aria-hidden /> Мысль
          </button>
          <button
            className="pick-marker"
            aria-label="Выбрать цвет мысли"
            title="Выбрать цвет мысли"
            onClick={() => set({ ...selection, palette: true })}
          >
            ⌄
          </button>
          <button
            id="annotate"
            data-marker="note"
            title="Написать комментарий к цитате"
            onClick={() => apply(actions.annotate)}
          >
            <i aria-hidden /> Заметка
          </button>
          <button id="forkHere" onClick={() => apply(actions.fork)}>
            ⑂ Ветка
          </button>
        </>
      )}
    </div>
  )
}
