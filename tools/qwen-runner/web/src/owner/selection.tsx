import { inlineText } from '../markdown/Inline'
import { markerLabels, markerOf, thoughtColors } from '../../../kepos/markers.mjs'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Anchor, Note } from '../api/owner'
import type { Actions } from './Editor'
import './insight-controls.css'

export function InsightToggle({
  active,
  toggle,
  label = false,
  disabled,
}: {
  active?: boolean
  toggle: () => void
  label?: boolean
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="insight-toggle"
      aria-label="Инсайт"
      aria-pressed={!!active}
      title={active ? 'Снять отметку «Инсайт»' : 'Отметить как инсайт'}
      disabled={disabled}
      onClick={toggle}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
        fill={active ? 'currentColor' : 'none'}
        aria-hidden
      >
        <path d="m12 2 3 6.4 7 .95-5.1 4.95 1.3 7-6.2-3.4-6.2 3.4 1.3-7L2 9.35l7-.95Z" />
      </svg>
      {label && 'Инсайт'}
    </button>
  )
}

export function thoughtAt(notes: Note[], anchor: Anchor) {
  return notes.find(
    (n) =>
      !n.parent &&
      n.at === anchor.at &&
      n.side === anchor.side &&
      n.start === anchor.start &&
      n.quote === anchor.quote &&
      markerOf(n) !== 'note',
  )
}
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
    const visible = inlineText(quote)
    start = text.indexOf(visible)
    if (start >= 0) quote = visible
  }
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
  const startNode = range.startContainer
  const element = startNode instanceof Element ? startNode : startNode.parentElement
  const host = element?.closest<HTMLElement>('.content')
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
  return { palette: false, anchor, host, trimmed: quote, rect, clicked: false }
}
export function SelectionMenu({
  feed,
  actions,
  notes,
  thoughts,
}: {
  feed: React.RefObject<HTMLElement | null>
  actions: Actions
  notes: Note[]
  thoughts: React.RefObject<Map<Note, Range>>
}) {
  const [selection, set] = useState<ReturnType<typeof readSelection>>()
  const menu = useRef<HTMLDivElement>(null)
  const thought = selection && thoughtAt(notes, selection.anchor)
  useLayoutEffect(() => {
    if (!selection || !menu.current) return
    const { rect } = selection
    const { width, height } = menu.current.getBoundingClientRect()
    const left = rect.left + (rect.width - width) / 2
    const top = rect.top > height + 11 ? rect.top - height - 6 : rect.bottom + 6
    menu.current.style.left = Math.max(5, Math.min(innerWidth - width - 5, left)) + 'px'
    menu.current.style.top = Math.max(5, Math.min(innerHeight - height - 5, top)) + 'px'
  }, [selection, thought])
  useEffect(() => {
    const feedHost = feed.current!
    function click(event: MouseEvent) {
      if (!(event.target instanceof Element) || menu.current?.contains(event.target)) return
      const host = event.target.closest<HTMLElement>('.content')
      if (
        !host ||
        !feedHost.contains(host) ||
        event.target.closest('a, button, input') ||
        !getSelection()?.isCollapsed ||
        document.querySelector('dialog[open]')
      ) {
        set((current) => (current?.clicked ? undefined : current))
        return
      }
      // Test individual lines so a tap in the unmarked margin doesn't match.
      // For overlapping thoughts, prefer the more specific quote.
      let hit: Note | undefined
      for (const [note, range] of thoughts.current) {
        if (!host.contains(range.startContainer) || (hit && hit.quote.length <= note.quote.length)) continue
        if (
          [...range.getClientRects()].some(
            (r) =>
              r.left <= event.clientX &&
              event.clientX <= r.right &&
              r.top <= event.clientY &&
              event.clientY <= r.bottom,
          )
        )
          hit = note
      }
      if (!hit) return set(undefined)
      const rect = new DOMRect(event.clientX, event.clientY - 12, 0, 24)
      set({ palette: true, anchor: hit, host, trimmed: hit.quote, rect, clicked: true })
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') set(undefined)
    }
    document.addEventListener('click', click)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('click', click)
      document.removeEventListener('keydown', escape)
    }
  }, [feed, thoughts])
  useEffect(() => {
    const host = feed.current!
    const select = () => {
      const next = readSelection(host)
      set((current) => {
        if (current?.clicked && !next && getSelection()?.isCollapsed) return current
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
      if (selection?.anchorNode && !selection.isCollapsed && host.contains(selection.anchorNode)) select()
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
  if (!selection || (selection.clicked && !thought)) return null
  function apply(action: (anchor: Anchor) => void) {
    set(undefined)
    const at = selection?.host.dataset.at
    if (at && at !== 'unsaved' && selection?.host.isConnected) action({ ...selection.anchor, at })
  }
  return (
    <div id="selection" ref={menu} onMouseDown={(event) => event.preventDefault()}>
      {selection.palette ? (
        <div className="marker-palette">
          <div className="marker-swatches">
            <button
              aria-label={selection.clicked ? 'Закрыть' : 'Назад'}
              onClick={() => set(selection.clicked ? undefined : { ...selection, palette: false })}
            >
              {selection.clicked ? '×' : '‹'}
            </button>
            {thoughtColors.map((marker) => (
              <button
                key={marker}
                data-marker={marker}
                aria-pressed={thought ? markerOf(thought) === marker : undefined}
                aria-label={markerLabels[marker]}
                title={
                  (thought ? 'Изменить цвет · ' : 'Выделить и добавить на дерево · ') + markerLabels[marker]
                }
                onClick={() => apply((anchor) => actions.remember(anchor, marker))}
              >
                <i aria-hidden />
              </button>
            ))}
            <InsightToggle
              active={thought?.insight}
              toggle={() =>
                apply((anchor) =>
                  thought ? actions.toggleInsight(thought) : actions.remember(anchor, 'yellow', true),
                )
              }
            />
          </div>
          {thought && (
            <div className="marker-actions">
              <button
                onClick={() => {
                  set(undefined)
                  actions.toggleUnderline(thought)
                }}
              >
                {thought.underline === false ? 'Подчеркнуть' : 'Убрать линию'}
              </button>
              <button
                onClick={() => {
                  set(undefined)
                  actions.removeThought(thought)
                }}
              >
                Удалить мысль
              </button>
            </div>
          )}
        </div>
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
