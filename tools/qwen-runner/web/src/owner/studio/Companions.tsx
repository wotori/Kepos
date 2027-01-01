import { CompanionArchive } from './CompanionArchive'
import { Mind } from './Mind'
import { SourceLabel } from './SourceLabel'
import { LiveVisit, Path } from './LiveVisit'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  Backup,
  Character,
  Companion,
  CompanionCommand,
  CompanionResult,
  Entry,
  Traits,
} from '../../api/companion'
import type { OwnerApi, Model } from '../../api/owner'
import { describe } from '../../api/transport'
import { tr, uiText } from '../../i18n'
import { actions, traits } from '../behavior'
import { Bloom, Profile, Tune } from './CompanionProfile'
import { downloadGraph } from './graph'
import './companions.css'
import { useLab, type Library, type Send } from './Lab'
import { Import, Transfer } from './CharacterExchange'
import { Wardrobe } from './Avatar'
import { Policies, ConnectionPanel, Samples } from './Harness'

type Props = {
  api: OwnerApi
  model: string
  models: Model[]
  working: (busy: boolean) => void
  enter: (id: string) => void
  library: Library
  fromField: boolean
}

export function companionProblem(issue: string) {
  const hints: Record<string, string> = {
    archiveBusy: tr('Завершите автономный эксперимент и дождитесь окончания текущего хода.'),
    nameConflict: tr('Имя уже занято. Переименуйте одноимённого спутника в каталоге и повторите.'),
    credential: tr('Проверьте токен OpenRouter.'),
    graph: tr('Проверьте узлы и переходы графа.'),
    budget: tr('Достигнут лимит графа. Проверьте время и резерв токенов.'),
    quota: tr('Проверьте баланс и ограничения OpenRouter.'),
    provider: tr('Не удалось получить ответ API. Проверьте сеть и поддержку JSON Schema моделью.'),
    private: tr('Отключите отладку для использования внешней модели.'),
    busy: tr('Модель занята. Повторите позже.'),
    model: tr('Проверьте выбранную модель и доступность сервера.'),
    source: tr('Исходные данные изменились или удалены.'),
    revision: tr('Спутник изменился в другой вкладке. Обновите данные.'),
    limit: tr('В каталоге может быть до 32 спутников.'),
    invalid: tr('Проверьте имя и параметры спутника.'),
    storage: tr('Не удалось открыть базу спутника.'),
  }
  return hints[issue] ?? tr('Операция не выполнена.')
}

function Create({ busy, send, cancel }: { busy: boolean; send: Send; cancel?: () => void }) {
  const [name, set] = useState('')
  const [template, open] = useState<Character>()
  const [backup, keep] = useState<Backup>()
  if (template)
    return (
      <div className="cp-shell cp-start">
        <Transfer
          backup={backup}
          blueprint={template}
          {...{ send, busy }}
          imported
          cancel={() => open(undefined)}
        />
      </div>
    )
  return (
    <div className="cp-shell cp-start">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim()) void send({ op: 'create', name: name.trim() })
        }}
      >
        <Bloom id={name} values={{ curiosity: 68, empathy: 60, resolve: 76 }} />
        <h4>{tr('Новый спутник')}</h4>
        <p>
          {tr(
            'У каждого свой характер и своя история. Общение меняет черты, а что запомнить надолго, решаете вы.',
          )}
        </p>
        <label>
          {tr('Имя спутника')}
          <input
            required
            type="text"
            maxLength={24}
            value={name}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => set(e.target.value)}
          />
        </label>
        <div className="sg-actions">
          <button type="submit" className="sg-primary" disabled={busy || !name.trim()}>
            {tr('Создать спутника')}
          </button>
          <Import
            send={send}
            busy={busy}
            open={(c, b) => {
              open(c)
              keep(b)
            }}
          />
          <button type="button" disabled={busy} onClick={() => void send({ op: 'archived' })}>
            {tr('Архив')}
          </button>
          {cancel && (
            <button type="button" disabled={busy} onClick={cancel}>
              {tr('Отмена')}
            </button>
          )}
        </div>
        <Samples busy={busy} load={(character) => void send({ op: 'preview', character }, open)} />
      </form>
    </div>
  )
}

function Past({ entry, name }: { entry: Entry; name: string }) {
  const { step, message, reply, kind, before, after, action } = entry
  const label = kind === 'talk' ? tr('Вы') : kind === 'tick' ? tr('Шаг мира') : tr('Настройки характера')
  return (
    <div className="cp-turn" data-kind={kind}>
      <small>
        {String(step).padStart(3, '0')} / {label}
        {kind !== 'talk' && (
          <>
            {' '}
            · <SourceLabel source={entry.source} />
          </>
        )}
      </small>
      {kind !== 'tune' && <p>{kind === 'tick' ? uiText(message) : message}</p>}
      {action !== 'tune' && (
        <small className="cp-name">
          {name}
          {kind === 'talk' && (
            <>
              {' '}
              · {tr(actions[action])} · <SourceLabel source={entry.source} />
            </>
          )}
        </small>
      )}
      {reply && <p>{kind === 'tick' ? uiText(reply) : reply}</p>}
      <div className="cp-diff">
        {(Object.keys(traits) as (keyof Traits)[]).map((key) => {
          const change = after[key] - before[key]
          return (
            change !== 0 && (
              <code key={key} data-fell={change < 0}>
                {tr(traits[key])} {change > 0 ? '+' : ''}
                {change}
              </code>
            )
          )
        })}
      </div>
    </div>
  )
}

function Memories({ person, send, busy }: { person: Companion; send: Send; busy: boolean }) {
  const [include, set] = useState(false)
  const target = { id: person.id, revision: person.revision }
  const confirmed = person.memories.some((m) => m.approved)
  return (
    <div className="cp-memories">
      <p>
        {tr('Спутник видит недавние реплики. В долгосрочную память попадают только подтверждённые цитаты.')}
      </p>
      {person.memories.length === 0 && <p>{tr('Нет новых предложений')}</p>}
      {person.memories.length >= 48 && (
        <p role="status">{tr('Память заполнена. Освободите место для новых предложений.')}</p>
      )}
      {person.memories.map((item) => (
        <div className="cp-note" key={item.id}>
          <small>
            {item.approved ? tr('Запомнено') : tr('На проверке')} · {tr('Шаг')} {item.step} ·{' '}
            <SourceLabel source={item.source} proposal />
          </small>
          <p>{item.text}</p>
          <div className="sg-actions">
            {!item.approved && (
              <button
                className="sg-primary"
                disabled={busy}
                onClick={() => void send({ op: 'approve', ...target, memoryId: item.id })}
              >
                {tr('Подтвердить')}
              </button>
            )}
            <button
              disabled={busy}
              onClick={() => {
                if (
                  !item.approved ||
                  window.confirm(tr('Забыть запись? Исходное сообщение останется в чате.'))
                )
                  void send({ op: 'forget', ...target, memoryId: item.id })
              }}
            >
              {item.approved ? tr('Забыть') : tr('Отклонить')}
            </button>
          </div>
        </div>
      ))}
      <div className="cp-export">
        <h3>{tr('Граф развития')}</h3>
        <p>{tr('В graph.json войдут имя, черты и данные о действиях. Переписка останется на устройстве.')}</p>
        <label>
          <input
            type="checkbox"
            checked={confirmed && include}
            disabled={!confirmed || busy}
            onChange={(event) => set(event.target.checked)}
          />
          {tr('Включить подтверждённые записи')}
        </label>
        {include && confirmed && (
          <p role="status">{tr('Файл будет содержать ваши подтверждённые цитаты.')}</p>
        )}
        <button
          disabled={busy}
          onClick={async () => {
            if (await send({ op: 'graph', ...target, includeMemories: confirmed && include })) set(false)
          }}
        >
          {tr('Скачать граф')}
        </button>
      </div>
    </div>
  )
}

// One host-validated step at a time. Never catch up in the background,
// and never retry a failed write with the previous revision.
function useWatch(person: Companion, send: Send, busy: boolean) {
  const { id, revision } = person
  const [remaining, set] = useState(0)
  useEffect(() => {
    if (!remaining) return
    const stop = () => set(0)
    const timer = busy
      ? undefined
      : window.setTimeout(async () => {
          if (document.hidden) return stop()
          const ok = await send({ op: 'tick', id, revision })
          set((n) => (ok ? Math.max(0, n - 1) : 0))
        }, 3000)
    document.addEventListener('visibilitychange', stop)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', stop)
    }
  }, [remaining, id, revision, send, busy])
  return { remaining, start: () => set(6), stop: () => set(0) }
}

function Room({
  api,
  trace,
  modelUsed,
  person,
  model,
  models,
  send,
  pending,
  companions,
  create,
  enter,
  library,
  fromField,
  tested,
}: Pick<Props, 'api' | 'model' | 'models' | 'enter' | 'library' | 'fromField'> & {
  trace?: CompanionResult['trace']
  modelUsed?: boolean
  person: Companion
  send: Send
  pending?: CompanionCommand['op']
  tested: CompanionResult['tested']
  companions: CompanionResult['companions']
  create: () => void
}) {
  const [panel, show] = useState<
    'talk' | 'mind' | 'tune' | 'memory' | 'avatar' | 'harness' | 'connection' | 'transfer'
  >(fromField ? 'harness' : 'talk')
  const [blueprint, prepare] = useState<Character>()
  const { bindings } = useLab()
  const connection = bindings.get(person.id)
  const [message, set] = useState('')
  const [selected, select] = useState(model)
  const log = useRef<HTMLDivElement>(null)
  const target = { id: person.id, revision: person.revision }
  const eligible = models.filter((m) => !m.load)
  const active = eligible.some((m) => m.id === selected) ? selected : ''
  const count = person.memories.filter((m) => !m.approved).length
  const busy = !!pending
  const { remaining, start, stop } = useWatch(person, send, busy)
  const [details, expand] = useState(false)
  const watching = tr('6 шагов мира с интервалом 3 секунды, без модели')
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [panel, person.history.at(-1)?.step, pending === 'talk'])
  return (
    <div className="cp-shell" onInput={stop}>
      <div className="cp-side" data-expanded={details}>
        <div className="cp-controls">
          <select
            aria-label={tr('Выбрать спутника')}
            value={person.id}
            disabled={busy}
            onChange={(e) => void send({ op: 'open', id: e.target.value })}
          >
            {companions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <button
            aria-label={tr('Новый спутник')}
            title={tr('Новый спутник')}
            disabled={busy}
            onClick={() => {
              stop()
              create()
            }}
          >
            ＋
          </button>
          <button
            aria-label={tr('Обновить данные')}
            title={tr('Обновить данные')}
            disabled={busy}
            onClick={() => {
              stop()
              void send({ op: 'open', id: person.id })
            }}
          >
            ↻
          </button>
        </div>
        <button
          className="cp-toggle"
          aria-expanded={details}
          aria-label={details ? tr('Скрыть состояние') : tr('Показать состояние')}
          onClick={() => expand(!details)}
        >
          <Bloom id={person.id} values={person.traits} />
          {tr('Черты')} {details ? '↑' : '↓'}
        </button>
        <Profile person={person} />
        <div className="cp-controls">
          <button
            disabled={busy}
            aria-pressed={panel === 'tune'}
            onClick={() => {
              stop()
              expand(false)
              show(panel === 'tune' ? 'talk' : 'tune')
            }}
          >
            {tr('Настроить')}
          </button>
          <button
            disabled={busy || panel === 'tune'}
            title={tr(
              'Симуляция без модели. Спутник реагирует на мир и черты соседей. Память остаётся личной.',
            )}
            onClick={() => {
              stop()
              expand(false)
              show('talk')
              void send({ op: 'tick', ...target })
            }}
          >
            {tr('Шаг мира')}
          </button>
          <button
            className="cp-watch"
            aria-label={remaining ? tr('Стоп') : tr('Наблюдать')}
            title={remaining ? tr('Стоп') : watching}
            disabled={(!remaining && busy) || panel === 'tune'}
            aria-pressed={remaining > 0}
            onClick={() => {
              if (remaining) return stop()
              expand(false)
              show('talk')
              start()
            }}
          >
            {remaining ? '■ ' + remaining : '▶'}
          </button>
        </div>
        <p className="cp-tip">
          {remaining
            ? watching
            : tr('Симуляция без модели. Спутник реагирует на мир и черты соседей. Память остаётся личной.')}
        </p>
      </div>
      <div className="cp-main">
        <div className="cp-tabs">
          <button
            disabled={busy}
            aria-pressed={panel === 'talk'}
            onClick={() => {
              stop()
              expand(false)
              show('talk')
            }}
          >
            {tr('Разговор')}
          </button>
          <button
            disabled={busy}
            aria-pressed={panel === 'memory'}
            onClick={() => {
              stop()
              expand(false)
              show('memory')
            }}
          >
            {tr('Воспоминания')}
            {count > 0 && <b> · {count}</b>}
          </button>
          {(
            [
              ['mind', 'Опыт'],
              ['avatar', 'Аватар'],
              ['harness', 'Харнес'],
              ['connection', 'Модель'],
              ['transfer', 'Перенос'],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              disabled={busy}
              aria-pressed={panel === v}
              onClick={() => {
                stop()
                expand(false)
                if (v === 'transfer') {
                  void send({ op: 'template', ...target, experience: true }, (c) => {
                    prepare(c)
                    show(v)
                  })
                } else show(v)
              }}
            >
              {tr(label)}
              {v === 'connection' && connection && ' •'}
            </button>
          ))}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              stop()
              void send({ op: 'archived' })
            }}
          >
            {tr('Архив')}
          </button>
          <button
            type="button"
            className="cp-field"
            disabled={busy || panel === 'tune'}
            onClick={() => {
              stop()
              enter(person.id)
            }}
          >
            {tr('На поле')} ↗
          </button>
        </div>
        {panel === 'mind' && (
          <div className="cp-scroll">
            <Mind person={person} {...{ send, busy }} />
          </div>
        )}
        {panel === 'avatar' && (
          <div className="cp-scroll">
            <Wardrobe {...{ person, send, busy }} />
          </div>
        )}
        {panel === 'harness' && (
          <div className="cp-scroll">
            <Policies {...{ person, send, busy, library, tested }} />
          </div>
        )}
        {panel === 'connection' && (
          <div className="cp-scroll">
            <ConnectionPanel id={person.id} {...{ models, busy }} />
          </div>
        )}
        {panel === 'transfer' && blueprint && (
          <div className="cp-scroll">
            <Transfer target={target} {...{ blueprint, send, busy }} />
          </div>
        )}
        {panel === 'tune' && (
          <div className="cp-scroll">
            <Tune
              key={person.revision}
              person={person}
              busy={busy}
              cancel={() => show('talk')}
              save={async (config) => {
                if (await send({ op: 'tune', ...target, config })) show('talk')
              }}
            />
          </div>
        )}
        {panel === 'memory' && (
          <div className="cp-scroll">
            <Memories key={person.revision} {...{ person, send, busy }} />
          </div>
        )}
        {panel === 'talk' && (
          <>
            <div className="cp-history cp-scroll" ref={log} role="log" aria-label={tr('Разговор')}>
              {!person.history.length && pending !== 'talk' && (
                <div className="cp-intro">
                  <h4>{tr('О чём поговорим?')}</h4>
                  <p>
                    {tr('Расскажите о себе или сделайте шаг мира, чтобы увидеть первую реакцию без модели.')}
                  </p>
                </div>
              )}
              {!!person.history.length && (
                <small className="cp-limit">{tr('В истории хранятся последние 30 событий.')}</small>
              )}
              {person.history.map((entry) => (
                <Past key={entry.step} entry={entry} name={person.config.name} />
              ))}
              {trace?.length && pending !== 'talk' ? <Path visits={trace} model={modelUsed} /> : null}
              {pending === 'talk' && (
                <div className="cp-turn">
                  <p>{message}</p>
                  <small role="status">{tr('Жду ответа модели…')}</small>
                  <LiveVisit id={person.id} api={api} />
                </div>
              )}
            </div>
            <form
              className="cp-write"
              onSubmit={async (e) => {
                e.preventDefault()
                stop()
                if (
                  !busy &&
                  (connection || active) &&
                  message.trim() &&
                  (await send({
                    op: 'talk',
                    ...target,
                    message: message.trim(),
                    ...(connection ?? { model: active }),
                  }))
                )
                  set('')
              }}
            >
              <input
                type="text"
                aria-label={tr('Сообщение спутнику')}
                placeholder={tr('Сообщение спутнику')}
                autoComplete="off"
                value={pending === 'talk' ? '' : message}
                maxLength={560}
                readOnly={busy}
                onChange={(e) => set(e.target.value)}
              />
              <div className="cp-controls">
                {connection ? (
                  <button
                    type="button"
                    className="lab-bound"
                    disabled={busy}
                    onClick={() => show('connection')}
                  >
                    {connection.model} ▾
                  </button>
                ) : (
                  <select
                    aria-label={tr('Модель спутника')}
                    disabled={busy}
                    value={active}
                    onChange={(e) => select(e.target.value)}
                  >
                    <option value="">{tr('Выберите модель')}</option>
                    {eligible.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                )}
                {message.length > 500 && <code>{message.length}/560</code>}
                <button
                  type="submit"
                  className="sg-primary"
                  disabled={busy || !(connection || active) || !message.trim()}
                >
                  {tr('Отправить')}
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  )
}

export function Companions({ api, model, models, working, enter, library, fromField }: Props) {
  const { last, visit } = useLab()
  const initial = useRef(last)
  const [data, update] = useState<CompanionResult>()
  const [creating, create] = useState(false)
  const [archive, showArchive] = useState<CompanionResult>()
  const [pending, setPending] = useState<CompanionCommand['op']>()
  const [issue, showIssue] = useState('')
  const request = useRef<AbortController | null>(null)
  const send = useCallback<Send>(
    async (command, receive) => {
      if (request.current) return false
      const controller = new AbortController()
      request.current = controller
      setPending(command.op)
      working(true)
      showIssue('')
      const query = async (command: CompanionCommand) => {
        const result = await api.call('/studio', { action: 'companion', command }, controller.signal)
        if ('issue' in result) throw Error(companionProblem(result.issue))
        if (!('companions' in result)) throw Error(tr('Операция не выполнена.'))
        return result
      }
      try {
        let result = await query(command)
        if (command.op === 'archived') {
          if (!controller.signal.aborted) showArchive(result)
          return !controller.signal.aborted
        }
        if (command.op === 'archive' && !controller.signal.aborted) {
          showArchive(undefined)
          update(result)
        }
        if (
          (command.op === 'list' || (command.op === 'archive' && !command.restore)) &&
          result.companions.length &&
          !controller.signal.aborted
        )
          result = await query({
            op: 'open',
            id: result.companions.find((c) => c.id === initial.current)?.id ?? result.companions[0].id,
          })
        if (controller.signal.aborted) return false
        if (receive) {
          if (result.backup) {
            receive(result.backup.character, result.backup)
            return true
          }
          if (!result.character) throw Error(tr('Операция не выполнена.'))
          receive(result.character)
          return true
        }
        if (command.op === 'backup' && result.backup) {
          downloadGraph(result.backup, 'kepos.private.json')
          return true
        }
        if (result.companion) visit(result.companion.id)
        if (command.op === 'graph' && result.graph) downloadGraph(result.graph, 'graph.json')
        update(result)
        create(false)
        return true
      } catch (e) {
        if (!controller.signal.aborted) showIssue(describe(e))
        return false
      } finally {
        if (request.current === controller) {
          request.current = null
          setPending(undefined)
          working(false)
        }
      }
    },
    [api, working, visit],
  )
  useEffect(() => {
    void send({ op: 'list' })
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [send])
  return (
    <>
      {issue && (
        <div className="sg-notice" role="alert">
          {issue}
        </div>
      )}
      {!!data?.unavailable && (
        <div className="sg-notice" role="status">
          {tr('Недоступные базы спутников пропущены')} · {data.unavailable}
        </div>
      )}
      {archive ? (
        <CompanionArchive
          data={archive}
          person={creating ? null : data?.companion}
          send={send}
          busy={!!pending}
          close={() => {
            showIssue('')
            showArchive(undefined)
          }}
        />
      ) : !data ? (
        <div className="sg-empty">
          {pending ? (
            tr('Загрузка…')
          ) : (
            <button onClick={() => void send({ op: 'list' })}>{tr('Повторить')}</button>
          )}
        </div>
      ) : creating || !data.companion ? (
        <Create
          busy={!!pending}
          send={send}
          cancel={
            data.companion
              ? () => {
                  showIssue('')
                  create(false)
                }
              : undefined
          }
        />
      ) : (
        <Room
          key={data.companion.id}
          person={data.companion}
          companions={data.companions}
          api={api}
          trace={data.trace}
          modelUsed={data.modelUsed}
          tested={data.tested}
          {...{ model, models, send, pending, enter, library, fromField }}
          create={() => {
            showIssue('')
            create(true)
          }}
        />
      )}
    </>
  )
}
