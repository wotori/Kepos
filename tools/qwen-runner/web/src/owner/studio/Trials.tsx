import type { Cost, Graph, Overview, Run, StudioRequest } from '../../api/studio'
import type { Model } from '../../api/owner'
import { tr } from '../../i18n'

export type TrialAnswer = Cost & {
  reply: string
  runId: string
  question: string
  model: string
  label: string
}
export type TrialState = {
  question: string
  model: string
  parent?: Run & Cost
  fromSeq?: number
  answers: TrialAnswer[]
}
type Props = {
  state: TrialState
  set: (next: TrialState) => void
  graph: Graph
  data: Overview
  models: Model[]
  busy: boolean
  trial: (request: StudioRequest) => Promise<Overview | undefined>
  inspect: (id: string) => void
}
export function Trials({ state, set, graph, data, models, busy, trial, inspect }: Props) {
  const { parent, question, model, answers } = state
  const active = data.versions[0] ?? data.personal
  async function run(compare: boolean) {
    const input = parent ? question : question.trim()
    if (!input || !model || busy) return
    const previous = parent?.reply && input === parent.question ? parent : undefined
    const results: TrialAnswer[] = previous
      ? [
          {
            reply: previous.reply!,
            tokens: previous.tokens,
            elapsedMs: previous.elapsedMs,
            runId: previous.id,
            question: input,
            model: previous.model ?? '',
            label: tr('Исходный ответ') + ' · v' + previous.revision,
          },
        ]
      : []
    set({ ...state, answers: [...results] })
    for (const g of compare && !previous ? [active, graph] : [graph]) {
      const result = await trial({
        action: 'trial',
        graph: g,
        question: input,
        model,
        ...(previous && { parentRunId: previous.id, fromSeq: state.fromSeq }),
      })
      if (!result?.trial) return
      results.push({
        ...result.trial,
        question: input,
        model,
        label: g === graph ? tr('Черновик') : tr('Активная') + ' · v' + g.revision,
      })
      set({ ...state, answers: [...results] })
    }
  }
  const canRun =
    !busy &&
    graph.on === 'owner.message' &&
    !!question.trim() &&
    models.some((m) => m.id === model && !m.load)
  return (
    <div className="sg-scroll">
      <div className="sg-trials">
        <div className="sg-inline">
          <h3>{tr('Входные данные')}</h3>
          <select
            disabled={busy}
            aria-label={tr('Модель для испытания')}
            value={model}
            onChange={(e) => set({ ...state, model: e.target.value })}
          >
            <option value="">{tr('Выберите модель')}</option>
            {models
              .filter((m) => !m.load)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
          </select>
        </div>
        {parent && state.fromSeq && (
          <div className="sg-inline">
            <p>
              {tr('Шаг')} {state.fromSeq} · {tr('До этого шага путь должен совпадать с исходным запуском.')}
            </p>
            <button disabled={busy} onClick={() => set({ ...state, fromSeq: undefined, answers: [] })}>
              {tr('С начала графа')}
            </button>
          </div>
        )}
        <textarea
          disabled={busy}
          aria-label={tr('Тестовый вопрос')}
          placeholder={tr('Введите вопрос для проверки поведения ассистента')}
          rows={4}
          maxLength={8000}
          value={question}
          onChange={(e) =>
            set({ ...state, question: e.target.value, answers: [], parent: undefined, fromSeq: undefined })
          }
        />
        <div className="sg-actions">
          <button className="sg-primary" disabled={!canRun} onClick={() => void run(false)}>
            {parent?.reply ? tr('Сравнить с исходным ответом') : tr('Запустить черновик')}
          </button>
          {!parent?.reply && (
            <button
              disabled={!canRun || JSON.stringify(graph) === JSON.stringify(active)}
              onClick={() => void run(true)}
            >
              {tr('Сравнить с активной')} · 2×
            </button>
          )}
          {busy && <span role="status">{tr('Жду ответа модели…')}</span>}
        </div>
        <p>
          {graph.on === 'owner.message'
            ? tr(
                'Испытание вызывает модель без записи в память. Ответы видны до закрытия Студии. В журнале сохраняются шаги.',
              )
            : tr('Для испытания выберите шаблон личного ассистента.')}
        </p>
        {graph.on === 'owner.message' && (
          <small>
            {parent
              ? tr('Сравнение использует контекст исходного вопроса и доступные записи той же версии.')
              : tr('При новом запуске граф может читать подтверждённые записи для всех проектов.')}
          </small>
        )}
        <div className="sg-columns">
          {answers.map((item) => (
            <article key={item.runId}>
              <div className="sg-inline">
                <b>{item.label}</b>
                <button onClick={() => inspect(item.runId)}>{tr('Журнал')} ↗</button>
              </div>
              <small>{item.model}</small>
              {(item.tokens != null || item.elapsedMs != null) && (
                <div className="sg-cost">
                  {item.tokens != null && (
                    <span>
                      {tr('Токены')} · {item.tokens}
                    </span>
                  )}
                  {item.elapsedMs != null && (
                    <span>
                      {tr('Время')} · {item.elapsedMs} {tr('мс')}
                    </span>
                  )}
                </div>
              )}
              <p>{item.reply}</p>
            </article>
          ))}
        </div>
      </div>
    </div>
  )
}
