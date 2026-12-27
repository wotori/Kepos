import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { Answer, Trace } from '../state/answer'
import './thinking.css'

const idle = () => () => {}
const count = new Intl.NumberFormat('ru-RU')

export function Thinking({ stream, trace }: { stream?: Answer; trace?: Trace }) {
  const data = useSyncExternalStore(stream?.subscribe ?? idle, stream?.trace ?? (() => trace))
  const pane = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const live = !!stream && !data?.answering

  // Follow the tail inside the disclosure only, until the reader scrolls up.
  useLayoutEffect(() => {
    const view = pane.current
    if (!view?.closest('details')?.open || !pinned.current) return
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && view.contains(selection.anchorNode)) return
    view.scrollTop = view.scrollHeight
  }, [data])

  if (!data) return null
  const { steps, thinking, truncated, plan } = data
  const label = thinking ? (live ? 'Thinking…' : 'Размышления модели') : live ? 'Ход работы…' : 'Ход работы'
  return (
    <details
      className="thinking"
      data-live={live}
      onToggle={(event) => {
        const view = pane.current
        if (event.currentTarget.open && live && pinned.current && view) view.scrollTop = view.scrollHeight
      }}
    >
      <summary>
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          aria-hidden
        >
          <path d="M2 7v2m3-5v8m3-10v12m3-9v6m3-4v2" />
        </svg>
        {label}
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          aria-hidden
        >
          <path d="M2 4l4 4 4-4" />
        </svg>
      </summary>
      <div
        ref={pane}
        className="thinking-body"
        tabIndex={0}
        onScroll={({ currentTarget: view }) => {
          pinned.current = view.scrollHeight - view.clientHeight - view.scrollTop <= 3
        }}
      >
        {plan && (
          <>
            <div className="thinking-source">План модели</div>
            <div className="thinking-text" dir="auto">
              {plan}
            </div>
          </>
        )}
        {steps.length > 0 && (
          <>
            <div className="thinking-source">Действия Kepos</div>
            <ol>
              {steps.map(({ label, characters }, i) => (
                <li key={i}>
                  {label}
                  {characters != null && <span> · {count.format(characters)} симв.</span>}
                </li>
              ))}
            </ol>
          </>
        )}
        {thinking && (
          <>
            {steps.length > 0 && <div className="thinking-source">Размышления модели</div>}
            <div className="thinking-text" dir="auto">
              {thinking}
            </div>
            {truncated && <div className="thinking-source">Показано начало размышлений</div>}
          </>
        )}
      </div>
    </details>
  )
}
