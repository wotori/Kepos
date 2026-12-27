import { useEffect, useMemo, useState } from 'react'
import type { Conversation, GraphData, OwnerApi } from '../api/owner'
import { describe } from '../api/transport'
import { Markdown, Visuals } from '../markdown/Markdown'
import { Modal } from '../components/Modal'
import { layout, type Step } from '../state/graph'
import { MapCanvas } from './MapCanvas'
import './conversation-map.css'

type Props = {
  api: OwnerApi
  chat: Conversation
  current?: string
  close: () => void
  visit: (step: Step) => void
  fork: (step: Step) => void
}

export default function ConversationMap(props: Props) {
  const {
    api,
    chat: { id },
    close,
  } = props
  const [graph, setGraph] = useState<GraphData>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    api.call('/graph', { id }).then(
      (data) => {
        if (active) setGraph(data)
      },
      (e) => {
        if (active) setError(describe(e))
      },
    )
    return () => {
      active = false
    }
  }, [api, id])
  return (
    <Modal
      id="conversationMap"
      title="Карта беседы"
      close={close}
      tools={
        graph && (
          <span className="map-summary">
            {graph.title} · Вопросов {graph.turns.length} · Ответвлений {graph.branches.length}
          </span>
        )
      }
    >
      {graph ? <MapContent {...props} graph={graph} /> : <p role="status">{error || 'Загружаю вопросы…'}</p>}
    </Modal>
  )
}

function MapContent({ graph, chat, current, visit, fork }: Props & { graph: GraphData }) {
  const { nodes, last } = useMemo(() => layout(graph), [graph])
  const tail = last.get(chat.branch)
  const here = tail && nodes.get(tail)?.empty ? tail : current
  const [selected, select] = useState(here)
  const step = nodes.get(selected ?? '') ?? nodes.get(tail ?? '') ?? nodes.values().next().value
  if (!step) return <p>Нет сохранённых вопросов.</p>
  return (
    <div className="map-layout">
      <MapCanvas nodes={nodes} selected={step.id} current={here} select={select} visit={visit} />
      <section className="map-detail" aria-label="Выбранный вопрос">
        <div key={step.id} className="map-reader">
          <div className="map-label" data-tone={step.lane % 5}>
            {step.title}
          </div>
          <h3>{step.empty ? 'Ветка без вопросов' : step.question}</h3>
          {step.fork && (
            <>
              <small>
                Из {step.fork.side === 'answer' ? 'ответа' : 'вопроса'} · {step.depth}
              </small>
              <blockquote>{step.fork.quote}</blockquote>
            </>
          )}
          {step.preview && (
            <>
              <small>Начало ответа</small>
              <Visuals.Provider value={null}>
                <Markdown text={step.preview} />
              </Visuals.Provider>
            </>
          )}
          {step.notes > 0 && <small>Заметок · {step.notes}</small>}
        </div>
        <div className="map-actions">
          <button className="primary" onClick={() => visit(step)}>
            {step.empty ? 'Перейти в ветку' : 'Открыть в чате'} ↗
          </button>
          {!step.empty && <button onClick={() => fork(step)}>Создать ветку</button>}
        </div>
      </section>
    </div>
  )
}
