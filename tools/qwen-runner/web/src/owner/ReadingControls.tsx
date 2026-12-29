import { tr } from '../i18n'
import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { shortcut, useShortcut } from './shortcuts'
import './reading.css'

// Anchor a line of text through reflow, including in the middle of a long answer.
function changeLayout(focused: boolean) {
  const feed = document.getElementById('feed')!
  const box = feed.getBoundingClientRect()
  const bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 1
  const y = box.top + Math.min(90, box.height / 2)
  const caret = document.caretPositionFromPoint?.(box.left + box.width / 2, y)
  const range = document.createRange()
  if (caret && feed.contains(caret.offsetNode) && caret.offsetNode.nodeType === Node.TEXT_NODE)
    range.setStart(caret.offsetNode, caret.offset)
  const anchor =
    range.startContainer !== document
      ? range
      : [...feed.querySelectorAll('article')].find((el) => el.getBoundingClientRect().bottom > y)
  const offset = anchor && anchor.getBoundingClientRect().top - box.top
  document.body.classList.toggle('reading', focused)
  if (bottom) feed.scrollTop = feed.scrollHeight
  else if (anchor && offset !== undefined)
    feed.scrollTop += anchor.getBoundingClientRect().top - feed.getBoundingClientRect().top - offset
}

const mobile = matchMedia('(max-width: 640px), (pointer: coarse)')
function subscribe(update: () => void) {
  mobile.addEventListener('change', update)
  return () => mobile.removeEventListener('change', update)
}

export function ReadingControls({
  openTree,
  resume,
  stop,
}: {
  openTree?: () => void
  resume?: boolean
  stop?: () => void
}) {
  const phone = useSyncExternalStore(subscribe, () => mobile.matches)
  const [focused, setFocused] = useState(false)
  useLayoutEffect(() => {
    if (resume) {
      changeLayout(true)
      setFocused(true)
    }
  }, [resume])
  function toggle() {
    if (!focused && phone) document.getElementById('input')?.blur()
    changeLayout(!focused)
    setFocused(!focused)
  }
  useLayoutEffect(
    () => () => {
      document.body.classList.remove('reading')
    },
    [],
  )
  useShortcut('F', toggle)
  useShortcut('Escape', focused ? toggle : undefined)
  useShortcut('T', openTree)
  const label = phone
    ? focused
      ? tr('К чату')
      : tr('Режим чтения')
    : focused
      ? tr('Выйти из фокуса')
      : tr('Фокус')
  return (
    <div className="reading-tools">
      {phone && focused && stop && <button onClick={stop}>{tr('Стоп')}</button>}
      {focused && openTree && (
        <button
          onClick={openTree}
          title={tr('Дерево беседы ·') + ' ' + shortcut('T')}
          aria-keyshortcuts={shortcut('T')}
        >
          {tr('Дерево')}
        </button>
      )}
      <button
        id="focusMode"
        aria-label={label}
        title={label + ' · ' + (focused ? 'Esc' : shortcut('F'))}
        aria-keyshortcuts={shortcut('F')}
        aria-pressed={focused}
        onClick={toggle}
      >
        <svg
          width="17"
          height="17"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d={focused ? 'M2 6h4V2m8 0v4h4M2 14h4v4m8 0v-4h4' : 'M2 7V2h5m6 0h5v5M2 13v5h5m6 0h5v-5'} />
          {!focused && <circle cx="10" cy="10" r="2" />}
        </svg>
        <span>{label}</span>
      </button>
    </div>
  )
}
