import { tr, locale } from '../i18n'
import { stageLabel } from '../i18n/stage'
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { Answer, Trace, ContextUsage, TaskUsage } from '../state/answer'
import './thinking.css'

const idle = () => () => {}
const count = (n: number) => n.toLocaleString(locale())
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
      title={tr('Контекст текущего запроса. Раскройте для подробностей')}
    >
      <span className="context-track" aria-hidden>
        <span style={{ width: Math.min(100, ratio * 100) + '%' }} />
      </span>
      {tr('Контекст') + ' '}
      {contextPercent(usage)}
    </span>
  )
}

function ContextDetails({ usage }: { usage: ContextUsage }) {
  const { capacity, input, output, limit, estimated, omitted } = usage
  return (
    <div className="context-details">
      <div>
        {tr('Контекст ·') + ' '}
        {estimated ? '≈' : ''}
        {count(input + output)} / {count(capacity)}
        {' ' + tr('ток.')}
      </div>
      <div>
        {tr('Вход') + ' '}
        {count(input)}
        {' ' + tr('· Вывод') + ' '}
        {count(output)} / {count(limit)}
        {' ' + tr('ток.')}
      </div>
      {estimated && <div>{tr('Приблизительно · нет полных счётчиков модели')}</div>}
      {omitted > 0 && (
        <div>
          {tr('Пропущено ранних пар сообщений ·') + ' '}
          {omitted}
        </div>
      )}
      {usage.recalled && <div>{tr(recallHint)}</div>}
    </div>
  )
}

function TaskDetails({ usage }: { usage: TaskUsage }) {
  const { calls, maxCalls, parts, repairs, input, output, maxOutput, elapsedMs, estimated } = usage
  const mark = estimated ? '≈' : ''
  return (
    <div className="task-details">
      <div>
        <span>
          {tr('Задание ·') + ' '}
          {(elapsedMs / 1000).toLocaleString(locale(), { maximumFractionDigits: 1 })}
          {' ' + tr('с')}
        </span>
        <span>
          {tr('Вызовы') + ' '}
          {calls} / {maxCalls}
        </span>
        <span>
          {tr('Части') + ' '}
          {parts}
        </span>
        <span>
          {tr('Исправления') + ' '}
          {repairs}
        </span>
      </div>
      <div>
        <span>
          {tr('Вход') + ' '}
          {mark}
          {count(input)}
        </span>
        <span>
          {tr('Вывод') + ' '}
          {mark}
          {count(output)} / {count(maxOutput)}
          {' ' + tr('ток.')}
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
  const label = thinking
    ? live
      ? tr('Размышляю…')
      : tr('Размышления модели')
    : live
      ? tr('Ход работы…')
      : tr('Ход работы')
  return (
    <details
      className="thinking"
      data-live={live}
      onToggle={(event) => {
        const view = pane.current
        if (event.currentTarget.open && live && pinned.current && view) view.scrollTop = view.scrollHeight
      }}
    >
      <summary aria-description={context?.recalled ? tr(recallHint) : undefined}>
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
        {stream && steps.at(-1)?.label.startsWith('Продолжаю ответ · ')
          ? stageLabel(steps.at(-1)!.label)
          : label}
        {context && <ContextGauge usage={context} />}
        {context?.recalled && (
          <span className="context-recall" title={tr(recallHint)}>
            {tr('Ранние вопросы ·') + ' '}
            {context.recalled}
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
            <div className="thinking-source">{tr('План модели')}</div>
            <div className="thinking-text" dir="auto">
              {plan}
            </div>
          </>
        )}
        {steps.length > 0 && (
          <>
            <div className="thinking-source">{tr('Действия Kepos')}</div>
            <ol>
              {steps.map(({ label, characters, context: usage }, i) => (
                <li key={i}>
                  {stageLabel(label)}
                  {usage ? (
                    <span className="step-usage">
                      <span>
                        {tr('Контекст') + ' '}
                        {contextPercent(usage)}
                      </span>
                      <span>
                        {tr('Вывод') + ' '}
                        {usage.estimated ? '≈' : ''}
                        {count(usage.output)}/{count(usage.limit)}
                      </span>
                      {characters != null && (
                        <span>
                          {count(characters)}
                          {' ' + tr('симв.')}
                        </span>
                      )}
                    </span>
                  ) : (
                    characters != null && (
                      <span>
                        {' '}
                        · {count(characters)}
                        {' ' + tr('симв.')}
                      </span>
                    )
                  )}
                </li>
              ))}
            </ol>
          </>
        )}
        {thinking && (
          <>
            {steps.length > 0 && <div className="thinking-source">{tr('Размышления модели')}</div>}
            <div className="thinking-text" dir="auto">
              {thinking}
            </div>
            {truncated && <div className="thinking-source">{tr('Показано начало размышлений')}</div>}
          </>
        )}
      </div>
    </details>
  )
}
