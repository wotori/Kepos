import { useEffect, useRef, useState } from 'react'
import { dateFormatter, tr } from '../../i18n'
import type { Cost, Overview, Run, Source, Trace } from '../../api/studio'
import type { OwnerApi } from '../../api/owner'
import { describe } from '../../api/transport'
import { Canvas } from './Canvas'
import { nodeTitle, portTitle } from './graph'

const stamp = dateFormatter({
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})
function kind(run: Run) {
  return (
    {
      assistant: tr('Мой ассистент'),
      trial: tr('Испытание'),
      file: tr('Файловый агент'),
      npc: tr('Персонаж'),
    }[run.kind] ?? run.kind
  )
}
function status(run: Run) {
  return (
    {
      running: tr('В работе'),
      waiting: tr('Ожидание'),
      completed: tr('Завершён'),
      cancelled: tr('Остановлен'),
      paused: tr('Пауза'),
      failed: tr('Ошибка'),
    }[run.status] ?? run.status
  )
}
type Props = {
  api: OwnerApi
  data: Overview
  chosen?: string
  select: (id: string) => void
  error: (text: string) => void
  visit: (source: Source) => void
  compare: (run: Run & Cost, fromSeq?: number) => void
  memory: () => void
  handle: (id: string, action: 'cancel' | 'resume') => void
  busy: boolean
}
export function Monitor({ api, data, chosen, select, error, visit, compare, memory, handle, busy }: Props) {
  const [trace, setTrace] = useState<Trace>()
  const [cursor, seek] = useState<number>()
  const [playing, play] = useState(false)
  const eventList = useRef<HTMLDivElement>(null)
  // A chat can still link to a run outside the recent overview page.
  const id = chosen ?? data.runs[0]?.id
  const listed = data.runs.find((r) => r.id === id)
  const live = trace?.run.id === id ? trace : undefined
  const run = live?.run ?? listed
  const [unavailable, fail] = useState(false)
  const events = live?.events ?? []
  const position = Math.max(0, Math.min(cursor ?? events.length - 1, events.length - 1))
  const step = events[position]
  useEffect(() => {
    play(false)
    seek(undefined)
    setTrace(undefined)
    if (!id) return
    fail(false)
    error('')
    let timer: number | undefined
    const controller = new AbortController()
    async function read(runId: string, after: number) {
      try {
        const result = await api.call('/studio', { action: 'trace', runId, after }, controller.signal)
        if (controller.signal.aborted) return
        if (!('run' in result)) throw Error(tr('Запуск недоступен.'))
        setTrace((prev) => ({
          ...result,
          events: after && prev?.run.id === runId ? [...prev.events, ...result.events] : result.events,
        }))
        if (result.run.status === 'running' || result.run.status === 'waiting') {
          timer = window.setTimeout(
            () => void read(runId, result.events.at(-1)?.seq ?? after),
            result.run.status === 'running' ? 750 : 4500,
          )
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setTrace(undefined)
          fail(true)
          error(describe(e))
        }
      }
    }
    void read(id, 0)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [api, id, data, error])
  useEffect(() => {
    if (!playing) return
    if (position >= events.length - 1) {
      play(false)
      return
    }
    const timer = window.setTimeout(() => seek(position + 1), 850)
    return () => clearTimeout(timer)
  }, [position, events.length, playing])
  useEffect(() => {
    const row = eventList.current?.querySelector<HTMLElement>('[aria-current=true]')
    if (row && eventList.current) {
      const root = eventList.current
      const item = row.getBoundingClientRect(),
        box = root.getBoundingClientRect()
      if (item.bottom > box.bottom || item.top < box.top)
        root.scrollTop += item.top - box.top - root.clientHeight / 2
    }
  }, [position, id])
  function jump(index: number) {
    play(false)
    seek(index)
  }
  if (!run && id)
    return (
      <div className="sg-empty">
        <strong>{unavailable ? tr('Запуск недоступен.') : tr('Читаю журнал…')}</strong>
        {data.runs.length > 0 && <button onClick={() => select(data.runs[0].id)}>{tr('Назад')}</button>}
      </div>
    )
  if (!run)
    return (
      <div className="sg-empty">
        <strong>{tr('Пока нет запусков')}</strong>
        <p>
          {tr('Отправьте сообщение в режиме «Мой ассистент» или проверьте черновик в разделе «Испытание».')}
        </p>
      </div>
    )
  const runs = listed ? data.runs : [run, ...data.runs]
  const persisted =
    run.chat && run.branch && run.turn && run.question && run.reply && run.status !== 'running'
  const kindOf = (node: string) => live?.graph.nodes.find((n) => n.id === node)?.kind
  const title = (node: string) => nodeTitle(kindOf(node) ?? node)
  const firstReply = events.findIndex((e) => e.type === 'started' && kindOf(e.nodeId) === 'chat.reply')
  const fork = (fromSeq?: number) => {
    const reply = events.find((e) => e.type === 'finished' && kindOf(e.nodeId) === 'chat.reply')
    compare({ ...run, tokens: reply?.tokens, elapsedMs: reply?.elapsedMs }, fromSeq)
  }
  const canFork =
    run.kind === 'assistant' &&
    persisted &&
    step?.type === 'started' &&
    position <= firstReply &&
    ['chat.reply', 'memory.read', 'branch.contains', 'loop.limit'].includes(kindOf(step.nodeId) ?? '')
  return (
    <div className="sg-grid sg-monitor">
      <div className="sg-list">
        <h3>
          {tr('Запуски')} · {runs.length}
        </h3>
        <div>
          {runs.map((r) => (
            <button key={r.id} aria-pressed={id === r.id} onClick={() => select(r.id)}>
              <span>
                {kind(r)} · v{r.revision}
              </span>
              <small>{stamp(r.at)}</small>
              <span className="sg-state" data-state={r.id === id ? run.status : r.status}>
                {status(r.id === id ? run : r)}
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="sg-replay">
        <div className="sg-bar">
          <b>{kind(run)}</b>
          <code>v{run.revision}</code>
          <span className="sg-state" data-state={run.status}>
            {status(run)}
          </span>
          <div className="spacer" />
          {persisted && (
            <button
              onClick={() => visit({ id: run.chat!, branch: run.branch!, turn: run.turn!, side: 'answer' })}
            >
              {tr('К ответу')} ↗
            </button>
          )}
          {run.status === 'waiting' && <button onClick={memory}>{tr('На проверке')} →</button>}
          {run.status === 'paused' && run.kind === 'assistant' && (
            <button disabled={busy} onClick={() => handle(run.id, 'resume')}>
              {tr('Возобновить')}
            </button>
          )}
          {['assistant', 'trial'].includes(run.kind) && ['paused', 'running'].includes(run.status) && (
            <button disabled={busy} onClick={() => handle(run.id, 'cancel')}>
              {tr('Остановить')}
            </button>
          )}
          {run.kind === 'assistant' && persisted && (
            <button onClick={() => fork()}>{tr('Сравнить с черновиком')}</button>
          )}
        </div>
        {live ? (
          <Canvas
            graph={live.graph}
            catalog={data.catalog}
            events={events}
            cursor={position}
            selected={step?.nodeId}
            select={(n) => {
              const i = events.findIndex((e, j) => j > position && e.nodeId === n)
              const found = i < 0 ? events.findIndex((e) => e.nodeId === n) : i
              if (found >= 0) jump(found)
            }}
          />
        ) : (
          <div className="sg-empty">{tr('Читаю журнал…')}</div>
        )}
        <div className="sg-bar sg-transport">
          <button
            aria-pressed={playing}
            disabled={events.length < 2}
            onClick={() => {
              if (!playing && position === events.length - 1) seek(0)
              play(!playing)
            }}
          >
            {playing ? tr('Пауза') : tr('Воспроизвести')}
          </button>
          <input
            aria-label={tr('Позиция в журнале')}
            type="range"
            min={0}
            step={1}
            value={position}
            max={Math.max(0, events.length - 1)}
            disabled={events.length < 2}
            onChange={(e) => jump(Number(e.target.value))}
          />
          <code>
            {step?.seq ?? 0} / {events.length}
          </code>
          {run.status === 'running' && (
            <button
              aria-pressed={cursor === undefined}
              onClick={() => {
                play(false)
                seek(undefined)
              }}
            >
              {tr('Следить')}
            </button>
          )}
        </div>
        <small className="sg-caption">{tr('Просмотр журнала не запускает модель и не меняет память.')}</small>
      </div>
      <div className="sg-inspector sg-timeline">
        <h3>{tr('Журнал событий')}</h3>
        <div ref={eventList} className="sg-event-list">
          {events.map((event, i) => (
            <button key={event.seq} onClick={() => jump(i)} aria-current={position === i}>
              <code>{String(event.seq).padStart(2, '0')}</code>
              <span>
                {title(event.nodeId)} · {event.visit}
                <small>
                  {portTitle(event.outcome ?? event.type)}
                  {event.next ? ' → ' + title(event.next) : ''}
                </small>
              </span>
            </button>
          ))}
        </div>
        <div className="sg-event-info">
          {step && (
            <>
              <h3>
                {title(step.nodeId)} · {step.visit}
              </h3>
              <div className="sg-inline">
                <code>
                  {step.nodeId} / {step.outcome ?? step.type}
                </code>
                {canFork && <button onClick={() => fork(step.seq)}>{tr('С этого шага')}</button>}
              </div>
              <div className="sg-inline">
                <span>
                  {tr('Время')} · {step.elapsedMs ?? '—'} {tr('мс')}
                </span>
                <span>
                  {tr('Токены')} · {step.tokens ?? '—'}
                </span>
              </div>
              {step.memoryIds?.length ? (
                <>
                  <h3>{step.outcome === 'ok' ? tr('Что вспомнил') : tr('Предложение')}</h3>
                  {step.memoryIds.map((id, index) => {
                    const item = data.memory.find(
                      (m) =>
                        m.id === id &&
                        m.revision === step.memoryRevisions?.[index] &&
                        !m.archived &&
                        (step.outcome === 'candidate' || m.status === 'approved'),
                    )
                    return item ? (
                      <button
                        className="sg-reference"
                        key={id}
                        onClick={() =>
                          visit({ id: item.chat, branch: item.branch, turn: item.turn, side: 'question' })
                        }
                      >
                        {item.key} · {item.value} ↗
                      </button>
                    ) : (
                      <p key={id}>{tr('Источник недоступен')}</p>
                    )
                  })}
                </>
              ) : null}
            </>
          )}
          <p>{run.model}</p>
          {run.question && (
            <details>
              <summary>{tr('Вопрос')}</summary>
              <p>{run.question}</p>
            </details>
          )}
          {run.reply && (
            <details>
              <summary>{tr('Ответ')}</summary>
              <p>{run.reply}</p>
            </details>
          )}
          {run.parentRunId && (
            <button onClick={() => select(run.parentRunId!)}>
              {tr('Исходный запуск')}
              {run.fromSeq ? ' · ' + tr('Шаг') + ' ' + run.fromSeq : ''}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
