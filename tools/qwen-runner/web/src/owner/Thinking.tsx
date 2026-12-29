import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { Answer, Trace, ContextUsage, TaskUsage } from '../state/answer'
import './thinking.css'

const idle = () => () => {}
const count = new Intl.NumberFormat('ru-RU')
const recallHint = 'В контекст вернулись отдельные вопросы из ранней части ветки без ответов модели.'

function contextPercent({ capacity, input, output, estimated }: ContextUsage) {
  const ratio = (input + output) / capacity
  return (estimated ? '≈' : '') + Math.min(100, Math.round(100 * ratio)) + '%'
}

function ContextGauge({ usage }: { usage: ContextUsage }) {
  const { capacity, input, output } = usage
  const ratio = (input + output) / capacity
  return (
    <span
      className="context-gauge"
      data-full={ratio >= 0.85}
      title="Контекст текущего запроса. Раскройте для подробностей"
    >
      <span className="context-track" aria-hidden>
        <span style={{ width: Math.min(100, ratio * 100) + '%' }} />
      </span>
      Контекст {contextPercent(usage)}
    </span>
  )
}

function ContextDetails({ usage }: { usage: ContextUsage }) {
  const { capacity, input, output, limit, estimated, omitted } = usage
  return (
    <div className="context-details">
      <div>
        Контекст · {estimated ? '≈' : ''}
        {count.format(input + output)} / {count.format(capacity)} ток.
      </div>
      <div>
        Вход {count.format(input)} · Вывод {count.format(output)} / {count.format(limit)} ток.
      </div>
      {estimated && <div>Приблизительно · нет полных счётчиков модели</div>}
      {omitted > 0 && <div>Пропущено ранних пар сообщений · {omitted}</div>}
      {usage.recalled && <div>{recallHint}</div>}
    </div>
  )
}

function TaskDetails({ usage }: { usage: TaskUsage }) {
  const { calls, maxCalls, parts, repairs, input, output, maxOutput, elapsedMs, estimated } = usage
  const mark = estimated ? '≈' : ''
  return (
    <div className="task-details">
      <div>
        <span>Задание · {(elapsedMs / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} с</span>
        <span>
          Вызовы {calls} / {maxCalls}
        </span>
        <span>Части {parts}</span>
        <span>Исправления {repairs}</span>
      </div>
      <div>
        <span>
          Вход {mark}
          {count.format(input)}
        </span>
        <span>
          Вывод {mark}
          {count.format(output)} / {count.format(maxOutput)} ток.
        </span>
      </div>
    </div>
  )
}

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
  const { steps, thinking, truncated, plan, context, budget } = data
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
      <summary aria-description={context?.recalled ? recallHint : undefined}>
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
        {context && <ContextGauge usage={context} />}
        {context?.recalled && (
          <span className="context-recall" title={recallHint}>
            Ранние вопросы · {context.recalled}
          </span>
        )}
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
        {budget && budget.calls > 0 && <TaskDetails usage={budget} />}
        {context && <ContextDetails usage={context} />}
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
              {steps.map(({ label, characters, context: usage }, i) => (
                <li key={i}>
                  {label}
                  {usage ? (
                    <span className="step-usage">
                      <span>Контекст {contextPercent(usage)}</span>
                      <span>
                        Вывод {usage.estimated ? '≈' : ''}
                        {count.format(usage.output)}/{count.format(usage.limit)}
                      </span>
                      {characters != null && <span>{count.format(characters)} симв.</span>}
                    </span>
                  ) : (
                    characters != null && <span> · {count.format(characters)} симв.</span>
                  )}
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
