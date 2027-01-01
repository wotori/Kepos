import { memo, useEffect, useRef, useState } from 'react'
import type { LifeEvent, LifeSession } from '../../api/life'
import type { OwnerApi, Model } from '../../api/owner'
import { dateFormatter, tr } from '../../i18n'
import { actions } from '../behavior'
import { companionProblem } from './Companions'
import { downloadGraph } from './graph'
import { LiveVisit, Path } from './LiveVisit'
import { LifeSetup, Resume } from './LifeSetup'
import { active, unsettled, useReference, type Life } from './LifeSession'
import type { useField } from './useField'
import './Life.css'

const when = dateFormatter({
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})
const clock = dateFormatter({ hour: '2-digit', minute: '2-digit', second: '2-digit' })
const status = (run: LifeSession) =>
  ({
    running: tr('В работе'),
    paused: tr('Пауза'),
    stopped: tr('Остановлен'),
    done: tr('Завершён'),
    failed: tr('Ошибка'),
  })[run.status]

function reason(code: string) {
  switch (code) {
    case 'turns':
      return tr('Выполнены все ходы.')
    case 'calls':
      return tr('Лимит вызовов исчерпан.')
    case 'deadline':
      return tr('Время эксперимента истекло.')
    case 'restart':
      return tr('После перезапуска нужно вручную продолжить эксперимент.')
    case 'limit':
    case 'budget':
      return tr('Превышен лимит запуска.')
    case 'graph':
      return tr('Не удалось проверить граф.')
    case 'invalid':
      return tr('Проверьте участников, модели и ограничения.')
    default:
      return companionProblem(code)
  }
}
function name(run: LifeSession, actor: string) {
  return actor === 'human' ? tr('Вы') : (run.names[actor] ?? actor)
}
function modelLabel(model?: string | null) {
  return !model || model === 'rules' ? tr('Правила · без модели') : model
}

type PlayProps = {
  life: Life
  api: OwnerApi
  available: Model[]
  field: ReturnType<typeof useField>
}
export function LifeNav({ life, disabled, manual }: { life: Life; disabled: boolean; manual: () => void }) {
  const running = life.ongoing
  const onAir = running && life.id === running.id
  const setup = life.mode === 'setup' || !!onAir
  return (
    <>
      <div className="lf-nav" role="group" aria-label={tr('Режим поля')}>
        <button disabled={disabled} aria-pressed={life.mode === 'manual'} onClick={manual}>
          {tr('Вручную')}
        </button>
        <button
          disabled={disabled}
          aria-pressed={setup}
          onClick={() => (running ? life.go('archive', running.id) : life.go('setup'))}
        >
          {running && <i aria-hidden="true" />}
          {tr('Автономия')}
        </button>
        <button
          disabled={disabled}
          aria-pressed={life.mode === 'archive' && !onAir}
          onClick={() => life.go('archive')}
        >
          {tr('Записи')}
        </button>
      </div>
      {running && !onAir && (
        <button className="lf-ongoing" disabled={disabled} onClick={() => life.go('archive', running.id)}>
          <span>{running.title}</span>
          <code>
            {status(running)} · {running.completed}/{running.turns} ↗
          </code>
        </button>
      )}
      {life.error && (
        <div role="alert" className="sf-error">
          {life.error}{' '}
          <button disabled={disabled} onClick={() => life.go(life.mode, life.id)}>
            {tr('Обновить данные')}
          </button>
        </div>
      )}
    </>
  )
}

function Archive({ life }: { life: Life }) {
  if (!life.runs.length)
    return (
      <div className="lf-blank">
        <h4>{tr('Здесь будут эксперименты')}</h4>
        <p>
          {tr(
            'Автономные сеансы сохраняются на этом компьютере. Откройте запись, чтобы посмотреть ходы, сравнить модели или создать ветку.',
          )}
        </p>
        <button onClick={() => life.go('setup')}>{tr('Новый эксперимент')}</button>
      </div>
    )
  return (
    <div className="lf-list">
      <h3>
        {tr('Эксперименты')} · {life.runs.length} / 64
      </h3>
      {life.runs.map((run) => {
        const models = new Set(Object.values(run.models).map(modelLabel))
        return (
          <button key={run.id} onClick={() => life.go('archive', run.id)}>
            <code>
              {when(run.startedAt)} · {status(run)}
            </code>
            <strong>
              {run.parent ? '↳ ' : ''}
              {run.title}
            </strong>
            <span>
              {run.completed}/{run.turns} · {models.size ? [...models].join(' · ') : modelLabel()}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function Injection({ life, run }: { life: Life; run: LifeSession }) {
  const [text, type] = useState('')
  return (
    <form
      className="lf-say"
      onSubmit={(e) => {
        e.preventDefault()
        if (text.trim())
          void life.send({ action: 'say', id: run.id, text: text.trim() }).then((ok) => {
            if (ok) type('')
          })
      }}
    >
      <input
        required
        value={text}
        maxLength={560}
        disabled={life.pending}
        onChange={(e) => type(e.target.value)}
        placeholder={tr('Вмешаться в разговор')}
        aria-label={tr('Вмешаться в разговор')}
      />
      <button disabled={!text.trim() || life.pending} aria-label={tr('Передать реплику')}>
        ↑
      </button>
    </form>
  )
}

function Controls({ life, run, api }: { life: Life; run: LifeSession; api: OwnerApi }) {
  const actors = life.events.at(-1)?.world.actors.filter((a) => a.id !== 'human') ?? []
  const next = actors[run.rotation % actors.length]
  return (
    <div className="lf-control">
      <div className="sf-row">
        <strong>{status(run)}</strong>
        <code>
          {tr('Ходов')} {run.completed}/{run.turns} ·{' '}
          {run.calls ? tr('Вызовов') + ' ' + run.usedCalls + '/' + run.calls : tr('Локальные правила')}
        </code>
      </div>
      <progress max={run.turns} value={run.completed} aria-label={tr('Выполнено ходов')} />
      {active(run) && (
        <>
          {run.acting ? (
            <>
              <small>
                {name(run, run.acting)} · {modelLabel(run.models[run.acting])} · {tr('Выполняю…')}
              </small>
              <LiveVisit id={run.acting} api={api} />
            </>
          ) : (
            run.status === 'running' &&
            run.nextAt && (
              <small>
                {tr('Следующий ход')}
                {next && ' · ' + name(run, next.id)} · {clock(run.nextAt)}
              </small>
            )
          )}
          <div className="sg-actions">
            {run.status === 'running' ? (
              <button
                className="sg-primary"
                disabled={life.pending}
                onClick={() => void life.send({ action: 'pause', id: run.id })}
              >
                {tr('Пауза')}
              </button>
            ) : (
              <Resume run={run} life={life} />
            )}
            <button disabled={life.pending} onClick={() => void life.send({ action: 'stop', id: run.id })}>
              {tr('Завершить')}
            </button>
          </div>
          <small>
            {tr('До')} {when(run.expiresAt)} · {run.interval} {tr('с между ходами')}
          </small>
        </>
      )}
      {!active(run) && run.acting && <small>{tr('Выполняю…')}</small>}
      {run.reason && (
        <small>
          {run.reason === 'restart' && run.status === 'failed'
            ? tr('Перезапуск прервал ход. Продолжите в новой ветке с последнего записанного события.')
            : reason(run.reason)}
        </small>
      )}
    </div>
  )
}

export function LifeDock({ life }: { life: Life }) {
  const { events, event, jump, position, current } = life
  if (!event || !current || life.branching) return null
  return (
    <div className="sf-dock lf-dock" role="group" aria-label={tr('Воспроизведение записи')}>
      <button
        aria-label={life.playing ? tr('Приостановить просмотр') : tr('Воспроизвести запись')}
        disabled={events.length < 2}
        onClick={life.toggle}
      >
        {life.playing ? 'Ⅱ' : '▶'}
      </button>
      <button
        aria-label={tr('Предыдущее событие')}
        disabled={position < 1}
        onClick={() => jump(position - 1)}
      >
        ←
      </button>
      <input
        type="range"
        min={0}
        max={events.length - 1}
        value={position}
        aria-label={tr('Событие записи')}
        onChange={(e) => jump(e.currentTarget.valueAsNumber)}
      />
      <button
        aria-label={tr('Следующее событие')}
        disabled={position === events.length - 1}
        onClick={() => jump(position + 1)}
      >
        →
      </button>
      <code>
        {event.seq}/{current.seq}
      </code>
      {active(current) && !life.following && <button onClick={() => jump()}>{tr('К эфиру')}</button>}
    </div>
  )
}

const Line = memo(
  function Line({ event, run }: { event: LifeEvent; run: LifeSession }) {
    const model = event.actor === 'human' ? null : modelLabel(event.modelUsed === false ? null : event.model)
    return (
      <>
        <strong>
          {name(run, event.actor)}
          {event.target ? ' → ' + name(run, event.target) : ''}
        </strong>
        <code>
          {clock(event.at)}
          {event.action ? ' · ' + tr(actions[event.action]) : ''}
        </code>
        <span>{event.text || tr('Начало эксперимента')}</span>
        {model && (
          <small>
            {[event.harness, event.modelRequested ? tr('Запрошена модель') + ' ' + model : model]
              .filter(Boolean)
              .join(' · ')}
          </small>
        )}
        {event.mood !== undefined && (
          <small className="lf-mood">
            {tr('Настроение')} {event.mood > 0 ? '+' : ''}
            {event.mood}
            {event.trust !== undefined && event.target && (
              <>
                {' '}
                · {tr('Доверие')} {event.trust}/100
              </>
            )}
          </small>
        )}
      </>
    )
  },
  (before, after) => before.event === after.event && before.run.id === after.run.id,
)

function Timeline({ life, run, api }: { life: Life; run: LifeSession; api: OwnerApi }) {
  const [compare, select] = useState('')
  const { events, event, position } = life
  const offset = compare === run.parent?.id ? run.parent.seq - 1 : 0
  const reference = useReference(api, compare, position + offset)
  const timeline = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const list = timeline.current
    const row = list?.querySelector<HTMLElement>('[aria-current=true]')
    if (!list || !row) return
    const { top, bottom } = row.getBoundingClientRect()
    const frame = list.getBoundingClientRect()
    if (top < frame.top || bottom > frame.bottom) list.scrollTop += top - frame.top
  }, [position, compare])
  const others = life.runs.filter((r) => r.id !== run.id && !unsettled(r))
  return (
    <>
      <div className="lf-timeline" ref={timeline} role="group" aria-label={tr('События эксперимента')}>
        {events.map((step, i) => (
          <button key={step.seq} aria-current={i === position} onClick={() => life.jump(i)}>
            <Line run={run} event={step} />
          </button>
        ))}
      </div>
      {!!event.trace?.length && <Path visits={event.trace} model={event.modelUsed} />}
      {!!others.length && (
        <label>
          {tr('Сравнить с записью')}
          <select value={compare} onChange={(e) => select(e.target.value)}>
            <option value="">{tr('Без сравнения')}</option>
            {others.map((r) => (
              <option key={r.id} value={r.id}>
                {r.id === run.parent?.id ? '↳ ' : ''}
                {when(r.startedAt)} · {r.title} ·{' '}
                {[...new Set(Object.values(r.models))].join(', ') || modelLabel()}
              </option>
            ))}
          </select>
        </label>
      )}
      {compare && (
        <div className="lf-reference">
          <h3>
            {tr('Для сравнения')} · {tr('Событие')} {position + offset + 1}
          </h3>
          {reference.error ||
            (!reference.current ? (
              tr('Читаю журнал…')
            ) : reference.event ? (
              <>
                <Line run={reference.current} event={reference.event} />
                {!!reference.event.trace?.length && (
                  <Path visits={reference.event.trace} model={reference.event.modelUsed} />
                )}
              </>
            ) : (
              tr('В этой записи меньше событий.')
            ))}
        </div>
      )}
    </>
  )
}

function Recording({ life, run, api, available, field }: PlayProps & { run: LifeSession }) {
  const { event, events } = life
  if (life.branching && event)
    return (
      <LifeSetup
        key={event.seq}
        life={life}
        world={event.world}
        names={field.names}
        model=""
        available={available}
        debug={false}
        fork={{ run, event, cancel: () => life.branch(false) }}
      />
    )
  const parent = life.runs.find((r) => r.id === run.parent?.id)
  return (
    <>
      <div className="lf-title">
        <h4>{run.title}</h4>
        <code>{when(run.startedAt)}</code>
        {parent && <button onClick={() => life.go('archive', parent.id)}>{tr('Исходная запись')} ↗</button>}
      </div>
      <Controls life={life} api={api} run={run} />
      {active(run) && <Injection life={life} run={run} />}
      {event ? <Timeline life={life} run={run} api={api} /> : <p>{tr('Читаю журнал…')}</p>}
      {!unsettled(run) && event && (
        <div className="sg-actions">
          <button
            className="sg-primary"
            disabled={life.pending || !!life.ongoing}
            onClick={() => {
              life.jump(life.position)
              life.branch(true)
            }}
          >
            {tr('Ветка с события')} {event.seq}
          </button>
          <button
            disabled={events.at(-1)?.seq !== run.seq}
            onClick={() => {
              if (
                confirm(
                  tr(
                    'Скачать карту и реплики с именами, моделями, путями по графу, настроением и доверием к адресату?',
                  ),
                )
              )
                downloadGraph({ format: 'kepos.experiment/1', session: run, events }, 'kepos.experiment.json')
            }}
          >
            {tr('Скачать запись')}
          </button>
          <button
            className="sg-delete"
            disabled={life.pending}
            onClick={() => {
              if (
                confirm(tr('Удалить запись без возможности восстановления? Спутники останутся в каталоге.'))
              )
                void life.send({ action: 'remove', id: run.id })
            }}
          >
            {tr('Удалить запись')}
          </button>
        </div>
      )}
    </>
  )
}

export function LifePanel(props: PlayProps) {
  const { life, field, available } = props
  if (life.mode === 'setup')
    return (
      <LifeSetup
        life={life}
        world={field.world!}
        names={field.names}
        model={field.model}
        available={available}
        debug={field.debug}
      />
    )
  if (!life.id) return <Archive life={life} />
  if (!life.current) return life.error ? null : <p>{tr('Читаю журнал…')}</p>
  return <Recording {...props} key={life.id} run={life.current} />
}
