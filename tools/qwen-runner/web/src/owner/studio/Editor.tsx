import { useRef, useState } from 'react'
import { tr } from '../../i18n'
import type { Graph, NodeDefinition, Overview } from '../../api/studio'
import { Canvas } from './Canvas'
import { connect, exportGraph, newNode, nodeTitle, portTitle, readGraph, withoutNode } from './graph'

type Props = {
  character?: boolean
  data: Overview
  graph: Graph
  change: (graph: Graph) => void
  replace: (graph: Graph) => void
  reset: () => void
  undo?: () => void
  redo?: () => void
  dirty: boolean
  error: (msg: string) => void
  validate: () => void
  publish: () => void
  test: () => void
  busy: boolean
}
function Budget({ graph, change }: Pick<Props, 'graph' | 'change'>) {
  const { budget } = graph
  const labels = {
    steps: tr('Шаги'),
    modelCalls: tr('Вызовы модели'),
    tokens: tr('Токены'),
    seconds: tr('Секунды'),
  }
  const max = { steps: 64, modelCalls: 8, tokens: 131072, seconds: 1800 }
  return (
    <details className="sg-budget">
      <summary>
        {tr('Лимиты запуска')}{' '}
        <small>
          {budget.steps} / {budget.modelCalls}
        </small>
      </summary>
      <div>
        {(Object.keys(labels) as (keyof Graph['budget'])[]).map((field) => (
          <label key={field}>
            {labels[field]}
            <input
              type="number"
              step={1}
              min={field === 'modelCalls' ? 0 : 1}
              max={max[field]}
              placeholder="—"
              value={budget[field] ?? ''}
              onChange={(e) =>
                change({
                  ...graph,
                  budget: {
                    ...budget,
                    [field]:
                      e.target.value === '' && (field === 'seconds' || field === 'tokens')
                        ? undefined
                        : Number(e.target.value),
                  },
                })
              }
            />
          </label>
        ))}
      </div>
    </details>
  )
}
export function Editor({
  character,
  data,
  graph,
  change,
  replace,
  reset,
  dirty,
  undo,
  redo,
  error,
  validate,
  publish,
  test,
  busy,
}: Props) {
  const [picked, select] = useState(graph.entry)
  const input = useRef<HTMLInputElement>(null)
  const selected = graph.nodes.find((n) => n.id === picked) ?? graph.nodes[0]
  const defs = data.catalog.filter((c) => c.on === graph.on)
  const def = defs.find((c) => c.kind === selected?.kind)
  function add(item: NodeDefinition) {
    const node = newNode(item, graph.nodes)
    change({ ...graph, nodes: [...graph.nodes, node] })
    select(node.id)
  }
  function patch(values: Partial<typeof selected>) {
    change({ ...graph, nodes: graph.nodes.map((n) => (n.id === selected.id ? { ...n, ...values } : n)) })
  }
  async function load(file?: File) {
    if (!file) return
    try {
      if (file.size > 131072) throw Error()
      const imported = readGraph(await file.text(), data.catalog)
      replace(imported)
    } catch {
      error(tr('Проверьте формат и типы узлов в файле.'))
    }
  }
  const personal = graph.on === 'owner.message'
  return (
    <div className="sg-edit" inert={busy}>
      <div className="sg-bar">
        {!character && (
          <select
            aria-label={tr('Шаблон или версия')}
            value=""
            onChange={(e) => {
              const choice = e.target.value
              const copy =
                choice === 'personal'
                  ? data.personal
                  : choice === 'npc'
                    ? data.npc
                    : data.versions.find((v) => v.revision === Number(choice))
              if (copy) replace(copy)
            }}
          >
            <option value="" disabled>
              {personal ? tr('Мой ассистент') : tr('Персонаж')} ·{' '}
              {dirty ? tr('Черновик') : 'v' + graph.revision}
            </option>
            <optgroup label={tr('Шаблоны')}>
              <option value="personal">{tr('Мой ассистент')}</option>
              <option value="npc">{tr('Персонаж')}</option>
            </optgroup>
            {data.versions.length > 0 && (
              <optgroup label={tr('Версии')}>
                {data.versions.map((v, i) => (
                  <option value={v.revision} key={v.revision}>
                    v{v.revision} · {i === 0 ? tr('Активная') : tr('Восстановить как черновик')}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        )}
        <button
          title={tr('Отменить правку')}
          aria-label={tr('Отменить правку')}
          disabled={!undo}
          onClick={undo}
        >
          ↶
        </button>
        <button
          title={tr('Повторить правку')}
          aria-label={tr('Повторить правку')}
          disabled={!redo}
          onClick={redo}
        >
          ↷
        </button>
        <button disabled={!dirty} onClick={reset}>
          {tr('Сбросить')}
        </button>
        <input
          type="file"
          accept=".json,application/json"
          hidden
          ref={input}
          onChange={(e) => {
            void load(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <button onClick={() => input.current?.click()}>{tr('Импорт')}</button>
        <button onClick={() => exportGraph(graph)}>{tr('Экспорт')}</button>
        <div className="spacer" />
        <button disabled={busy} onClick={validate}>
          {tr('Проверить')}
        </button>
        {character && (
          <button className="sg-primary" onClick={publish}>
            {tr('Вставить в харнес')}
          </button>
        )}
        {personal && (
          <>
            <button disabled={busy} onClick={test}>
              {tr('Испытать')}
            </button>
            <button
              className="sg-primary"
              disabled={busy || (!dirty && data.versions.length > 0)}
              onClick={publish}
            >
              {tr('Активировать')}
            </button>
          </>
        )}
      </div>
      <div className="sg-grid">
        <div className="sg-list sg-palette">
          <h3>{tr('Добавить узел')}</h3>
          <div>
            {defs.map((item) => (
              <button key={item.kind} disabled={graph.nodes.length >= 32} onClick={() => add(item)}>
                <span aria-hidden>＋</span>
                <span>
                  {nodeTitle(item.kind)}
                  <small>{item.kind}</small>
                </span>
              </button>
            ))}
          </div>
          <p>{tr('Соедините выход с входом другого узла или задайте переход справа.')}</p>
        </div>
        <Canvas {...{ graph, change, select }} selected={selected?.id} catalog={defs} />
        <div className="sg-inspector">
          <h3>{tr('Параметры узла')}</h3>
          <select
            aria-label={tr('Выбрать узел')}
            value={selected?.id}
            onChange={(e) => select(e.target.value)}
          >
            {graph.nodes.map((n, i) => (
              <option key={n.id} value={n.id}>
                {String(i + 1).padStart(2, '0')} · {nodeTitle(n.kind)}
              </option>
            ))}
          </select>
          {selected && def && (
            <>
              <div className="sg-inline">
                <code>{selected.id}</code>
                {selected.id === graph.entry ? (
                  <span className="sg-accent">{tr('Вход')}</span>
                ) : (
                  <button onClick={() => change({ ...graph, entry: selected.id })}>
                    {tr('Начинать здесь')}
                  </button>
                )}
              </div>
              {def.capability && (
                <p>
                  {tr('Требуется')} · <code>{def.capability}</code>
                </p>
              )}
              {def.params.includes('limit') && (
                <label>
                  {selected.kind === 'npc.wait'
                    ? tr('Минимальная пауза, с')
                    : selected.kind === 'loop.limit'
                      ? tr('Предел повторов')
                      : tr('Сколько записей читать')}
                  <input
                    type="number"
                    min={1}
                    max={selected.kind === 'loop.limit' ? 8 : 12}
                    value={selected.limit ?? ''}
                    onChange={(e) => patch({ limit: Number(e.target.value) })}
                  />
                </label>
              )}
              {def.params.includes('prompt') && (
                <label>
                  {tr('Инструкция модели')}
                  <textarea
                    rows={4}
                    maxLength={2000}
                    value={selected.prompt ?? ''}
                    onChange={(e) => patch({ prompt: e.target.value })}
                  />
                </label>
              )}
              {def.params.includes('text') && (
                <label>
                  {selected.kind === 'npc.guide' ? tr('Подсказка персонажу') : tr('Сообщение содержит')}
                  <input
                    type="text"
                    maxLength={120}
                    value={selected.text ?? ''}
                    onChange={(e) => patch({ text: e.target.value })}
                  />
                </label>
              )}
              {def.params.includes('source') && <p>{tr('Источник — только текущее сообщение владельца.')}</p>}
              {def.outcomes.length > 0 && <h3>{tr('Переходы')}</h3>}
              {def.outcomes.map((name) => (
                <label key={name}>
                  <span>
                    {portTitle(name)} <code>{name}</code>
                  </span>
                  <select
                    aria-label={portTitle(name) + ' · ' + name}
                    value={selected.next?.[name] ?? ''}
                    onChange={(e) => change(connect(graph, selected.id, name, e.target.value))}
                  >
                    <option value="">{tr('Нет связи')}</option>
                    {graph.nodes.map((n, i) => (
                      <option key={n.id} value={n.id}>
                        {String(i + 1).padStart(2, '0')} · {nodeTitle(n.kind)}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              <button
                className="sg-delete"
                disabled={graph.nodes.length < 2}
                onClick={() => change(withoutNode(graph, selected.id))}
              >
                {tr('Удалить узел')}
              </button>
            </>
          )}
          <Budget {...{ graph, change }} />
          <p>
            {personal
              ? tr(
                  'Активная версия используется в режиме «Мой ассистент». Импорт открывает черновик без запуска.',
                )
              : tr('Шаблон персонажа можно проверить и экспортировать для игрового сервера.')}
          </p>
        </div>
      </div>
    </div>
  )
}
