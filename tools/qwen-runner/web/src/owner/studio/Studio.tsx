import { useCallback, useEffect, useRef, useState } from 'react'
import { Modal } from '../../components/Modal'
import { tr } from '../../i18n'
import type { Model, OwnerApi, Project } from '../../api/owner'
import type { Graph, Overview, Source, StudioRequest, StudioResponse } from '../../api/studio'
import { describe } from '../../api/transport'
import { Editor } from './Editor'
import { Monitor } from './Monitor'
import { Memory } from './Memory'
import { Trials, type TrialState } from './Trials'
import './studio.css'
import { Lab } from './Lab'
import { Field } from './Field'
import type { World } from '../../api/field'
import { Companions } from './Companions'

type Props = {
  api: OwnerApi
  model: string
  models: Model[]
  projects: Project[]
  initialRun?: string
  close: () => void
  visit: (target: Source) => void
}
type Tab = 'editor' | 'runs' | 'trial' | 'memory' | 'companions' | 'field'
type Draft = { graph: Graph; base: number; past: Graph[]; future: Graph[] }

function problem({ issue, error }: Extract<StudioResponse, { issue: string }>) {
  const messages: Record<string, string> = {
    revision: tr('Версия изменилась в другой вкладке. Сохраните черновик в файл и обновите данные.'),
    source: tr('Исходные данные изменились или удалены.'),
    memory: tr('Запись изменилась. Обновите данные.'),
    busy: tr('Модель занята. Повторите позже.'),
    limit: tr('Превышен лимит запуска.'),
    model: tr('Проверьте выбранную модель и доступность сервера.'),
    graph: tr('Не удалось проверить граф.'),
    invalid_outcomes: tr('Соедините все выходы узла.'),
    invalid_parameters: tr('Проверьте параметры узла.'),
    incompatible_input: tr('Переход несовместим с предыдущим шагом.'),
    invalid_budget: tr('Проверьте лимиты запуска.'),
    missing_target: tr('Не найден узел назначения.'),
    missing_entry: tr('Выберите входной узел.'),
    premature_end: tr('Ветка завершается до обязательного действия.'),
    unbounded_or_over_budget: tr('Ограничьте цикл или увеличьте лимит шагов и вызовов.'),
    unreachable_node: tr('Нет пути от входа к этому узлу.'),
  }
  const key = error?.code ?? issue
  return [
    error?.nodeId,
    Object.hasOwn(messages, key) ? messages[key] : tr('Операция не выполнена.') + ' · ' + key,
  ]
    .filter(Boolean)
    .join(' · ')
}

export default function Studio(props: Props) {
  return (
    <Lab>
      <Workspace {...props} />
    </Lab>
  )
}
function Workspace({ api, model, models, projects, close, visit, initialRun }: Props) {
  const [tab, open] = useState<Tab>(initialRun ? 'runs' : 'editor')
  const [data, update] = useState<Overview>()
  const [draft, setDraft] = useState<Draft>()
  const [chosen, select] = useState(initialRun)
  const [busy, working] = useState(false)
  const scene = useRef<World | null>(null)
  const [fromField, link] = useState(false)
  const [visitor, place] = useState<string>()
  const [companionBusy, setCompanionBusy] = useState(false)
  const [problemText, error] = useState('')
  const [notice, info] = useState('')
  const [trial, setTrial] = useState<TrialState>({ model, question: '', answers: [] })
  const action = useRef<AbortController | null>(null)
  const active = data?.versions[0] ?? data?.personal
  const graph = draft?.graph ?? active
  const dirty = !!draft && JSON.stringify(graph) !== JSON.stringify(active)
  const refresh = useCallback(
    async (request: StudioRequest): Promise<Overview | undefined> => {
      if (action.current) return
      const controller = new AbortController()
      action.current = controller
      working(true)
      error('')
      info('')
      try {
        const response = await api.call('/studio', request, controller.signal)
        if (controller.signal.aborted) return
        if ('issue' in response) {
          if (request.action === 'trial' && request.fromSeq && response.issue === 'revision')
            throw Error(tr('Путь до шага изменился. Сравните с начала графа.'))
          throw Error(problem(response))
        }
        if (!('catalog' in response)) throw Error(tr('Операция не выполнена.'))
        update(response)
        if (request.action === 'publish') {
          setDraft(undefined)
          info(tr('Версия активирована.'))
        }
        if (request.action === 'validate') info(tr('Граф прошёл проверку.'))
        if (['approve', 'reject', 'forget', 'edit'].includes(request.action))
          setTrial((t) => ({ ...t, parent: undefined, fromSeq: undefined, question: '', answers: [] }))
        return response
      } catch (e) {
        if (!controller.signal.aborted) error(describe(e))
      } finally {
        if (controller === action.current) {
          action.current = null
          working(false)
        }
      }
    },
    [api],
  )
  useEffect(() => {
    void refresh({ action: 'overview' })
    return () => {
      action.current?.abort()
      action.current = null
    }
  }, [refresh])
  function discard() {
    return !dirty || window.confirm(tr('Отбросить несохранённый черновик?'))
  }
  function leave(source?: Source) {
    if (!discard()) return
    if (source) visit(source)
    else close()
  }
  function inspect(id: string) {
    select(id)
    open('runs')
  }
  function change(next: Graph) {
    if (!graph || !data) return
    info('')
    error('')
    setDraft({
      graph: next,
      base: draft?.base ?? data.versions[0]?.revision ?? 0,
      past: [...(draft?.past ?? []).slice(-39), graph],
      future: [],
    })
  }
  function replace(next: Graph) {
    if (!discard() || !data) return
    info('')
    error('')
    setDraft({ graph: next, base: data.versions[0]?.revision ?? 0, past: [], future: [] })
  }
  const tabs = {
    editor: tr('Конструктор'),
    runs: tr('Запуски'),
    trial: tr('Испытание'),
    memory: tr('Личная память'),
    companions: tr('Спутники'),
    field: tr('Поле'),
  }
  const compact = { ...tabs, editor: tr('Граф'), trial: tr('Тест'), memory: tr('Запомнено') }
  const pending = data?.memory.filter((m) => m.status === 'pending').length ?? 0
  const version = data?.versions[0]?.revision
  return (
    <Modal
      title={tr('Студия агентов')}
      id="agentStudio"
      close={() => leave()}
      tools={
        <>
          <div className="sg-nav">
            {(Object.keys(tabs) as Tab[]).map((name) => (
              <button
                key={name}
                aria-label={tabs[name]}
                disabled={busy || companionBusy}
                aria-pressed={tab === name}
                onClick={() => {
                  place(undefined)
                  link(false)
                  open(name)
                  info('')
                  error('')
                }}
              >
                <span className="sg-full">{tabs[name]}</span>
                <span className="sg-compact">{compact[name]}</span>{' '}
                {name === 'memory' && pending > 0 && <b>{pending}</b>}
              </button>
            ))}
          </div>
          {tab !== 'companions' && tab !== 'field' && version != null && (
            <code className="sg-version">
              {tr('Активная')} · v{version}
            </code>
          )}
          {((tab !== 'companions' && tab !== 'field') || !data) && (
            <button
              aria-label={tr('Обновить данные')}
              title={tr('Обновить данные')}
              disabled={busy}
              onClick={() => void refresh({ action: 'overview' })}
            >
              ↻
            </button>
          )}
        </>
      }
    >
      {(problemText || notice) && (
        <div className="sg-notice" role={problemText ? 'alert' : 'status'}>
          {problemText || notice}
        </div>
      )}
      {data && graph ? (
        <>
          {tab === 'editor' && (
            <Editor
              {...{ data, graph, change, replace, dirty, error, busy }}
              undo={
                draft?.past.length
                  ? () =>
                      setDraft({
                        ...draft,
                        graph: draft.past.at(-1)!,
                        past: draft.past.slice(0, -1),
                        future: [draft.graph, ...draft.future],
                      })
                  : undefined
              }
              redo={
                draft?.future.length
                  ? () =>
                      setDraft({
                        ...draft,
                        graph: draft.future[0],
                        past: [...draft.past, draft.graph],
                        future: draft.future.slice(1),
                      })
                  : undefined
              }
              reset={() => {
                if (discard()) {
                  setDraft(undefined)
                  error('')
                  info('')
                }
              }}
              validate={() => void refresh({ action: 'validate', graph })}
              publish={() => {
                if (window.confirm(tr('Сделать граф активным для новых сообщений ассистента?')))
                  void refresh({ action: 'publish', graph, baseRevision: draft?.base ?? version ?? 0 })
              }}
              test={() => open('trial')}
            />
          )}
          {tab === 'runs' && (
            <Monitor
              {...{ data, api, chosen, select, busy, error }}
              visit={leave}
              memory={() => {
                open('memory')
                void refresh({ action: 'overview' })
              }}
              handle={(runId, action) => void refresh({ action, runId })}
              compare={(run, fromSeq) => {
                setTrial({
                  question: run.question ?? '',
                  model: run.model ?? model,
                  parent: run,
                  fromSeq,
                  answers: [],
                })
                open('trial')
              }}
            />
          )}
          {tab === 'field' && (
            <Field
              profile={() => {
                place(undefined)
                link(true)
                open('companions')
              }}
              {...{ api, model, models }}
              working={setCompanionBusy}
              saved={scene}
              visitor={visitor}
            />
          )}
          {tab === 'companions' && (
            <Companions
              {...{ api, model, models }}
              working={setCompanionBusy}
              fromField={fromField}
              library={{
                data,
                draft: graph.on === 'npc.turn' ? graph : undefined,
                harnesses: data.harnesses ?? [],
                refresh,
                busy,
              }}
              enter={(id) => {
                place(id)
                open('field')
              }}
            />
          )}
          {tab === 'memory' && (
            <Memory
              items={data.memory}
              projects={projects}
              visit={leave}
              act={(request) => void refresh(request)}
              busy={busy}
            />
          )}
          {tab === 'trial' && (
            <Trials
              {...{ graph, data, models, busy, inspect }}
              state={trial}
              set={setTrial}
              trial={refresh}
            />
          )}
        </>
      ) : (
        busy && <div className="sg-empty">{tr('Загрузка…')}</div>
      )}
    </Modal>
  )
}
