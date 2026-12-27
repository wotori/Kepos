import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react'
import type { Anchor, Conversation, GraphData, Idea, Target, Thought } from '../api/owner'
import { describe } from '../api/transport'
import { Markdown, Visuals } from '../markdown/Markdown'
import { Modal } from '../components/Modal'
import { byTopic, layout, type Step } from '../state/graph'
import type { Threads } from '../state/threads'
import type { Actions } from './Editor'
import type { Navigation } from './Feed'
import type { LayoutChoice } from './TreeCanvas'
import { MapCanvas } from './MapCanvas'
import { shortcut, useShortcut } from './shortcuts'
import { Reflection } from './Reflection'
import { ExtractIdeas } from './ExtractIdeas'
import './conversation-map.css'

const TreeCanvas = lazy(() => import('./TreeCanvas'))

type Props = {
  initialTree: boolean
  treeLayout: LayoutChoice
  threads: Threads
  chat: Conversation
  model: string
  allowMultiple: boolean
  autoAvailable?: boolean
  close: () => void
  navigation: RefObject<Navigation | null>
  open: (target: Target) => Promise<Conversation | undefined>
  actions: Actions
}
type Focus = { id: string; index?: number }

function source(step: Step, thought?: Thought): Anchor {
  return thought
    ? { at: step.id, side: thought.side, start: thought.start, quote: thought.quote }
    : { at: step.id, side: 'question', start: 0, quote: step.question.slice(0, 2000) }
}

export default function ConversationMap({
  initialTree,
  treeLayout,
  threads,
  chat,
  model,
  allowMultiple,
  autoAvailable,
  close,
  navigation,
  open,
  actions,
}: Props) {
  const { id } = chat
  const { api } = threads
  const { autoIdeas, ideaRevision, analyzing, activity } = useSyncExternalStore(
    threads.subscribe,
    threads.snapshot,
  )
  const [tree, showTree] = useState(initialTree)
  useShortcut('T', () => (tree ? close() : showTree(true)), 'conversationMap')
  const [reflected, setReflected] = useState(false)
  const [extracting, setExtracting] = useState(false)
  const [reflecting, setReflecting] = useState(false)
  const [jump, setJump] = useState(0)
  function display(value: boolean) {
    setHover(undefined)
    setReflected(value)
  }
  const [graph, setGraph] = useState<GraphData>()
  const [error, setError] = useState('')
  const [current] = useState(() => navigation.current?.current())
  const [focus, setFocus] = useState<Focus>()
  const [hover, setHover] = useState<Focus>()
  const preview = useCallback(
    (step?: Step, index?: number) => setHover(step ? { id: step.id, index } : undefined),
    [],
  )
  const select = useCallback((id: string) => {
    setFocus({ id })
    setHover(undefined)
  }, [])
  const chooseIdea = useCallback((step: Step, index: number) => {
    setFocus({ id: step.id, index })
    setHover(undefined)
  }, [])

  useEffect(() => {
    let active = true
    api.call('/graph', { id, withThoughts: true }).then(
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
  }, [api, id, ideaRevision, chat.turns.length])
  function save(turn: string, ideas: Idea[]) {
    const generated = ideas.map((idea): Thought => ({ ...idea, side: 'answer', kind: 'model' }))
    setGraph(
      (previous) =>
        previous && {
          ...previous,
          turns: previous.turns.map((t) =>
            t.id === turn
              ? {
                  ...t,
                  analyzed: true,
                  ideas: [...(t.ideas ?? []).filter((i) => i.kind === 'note'), ...generated],
                }
              : t,
          ),
        },
    )
  }
  const data = useMemo(() => graph && layout(graph), [graph])
  const themes = useMemo(
    () => (graph?.topics && data ? byTopic(graph, data.nodes, graph.topics) : undefined),
    [graph, data],
  )
  const thematic = reflected ? themes : undefined
  const nodes = thematic?.nodes ?? data?.nodes
  const tail = data?.last.get(chat.branch)
  const here = tail && data?.nodes.get(tail)?.empty ? tail : current
  const pinned = nodes?.get(focus?.id ?? here ?? '') ?? nodes?.get(tail ?? '') ?? nodes?.values().next().value
  const hovered = tree && hover ? nodes?.get(hover.id) : undefined
  const step = hovered ?? pinned
  const index = hovered ? hover?.index : focus?.index
  const thought = index === undefined ? undefined : step?.ideas?.[index]
  const ideaRow = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const row = ideaRow.current
    const reader = row?.closest('.map-reader')
    if (!row || !reader) return
    const observer = new ResizeObserver(() => row.scrollIntoView({ block: 'nearest' }))
    observer.observe(reader)
    return () => observer.disconnect()
  }, [step?.id, index])
  async function visit(target: Step, idea?: Thought) {
    close()
    if (target.branch !== chat.branch && !(await open({ id, branch: target.branch }))) return
    if (!target.empty)
      requestAnimationFrame(() => {
        if (idea) navigation.current?.jump(source(target, idea))
        else navigation.current?.goTo(target.id)
      })
  }
  function fork(target: Step, idea?: Thought) {
    close()
    // An inherited quote belongs in the reader's current folder. A separate
    // path opened from the overview supplies its own folder and context.
    const branch = chat.turns.some((t) => t.id === target.id) ? chat.branch : target.branch
    actions.fork(source(target, idea), { id, branch })
  }
  const view = nodes &&
    pinned && {
      nodes,
      selected: pinned.id,
      current: here,
      select,
      visit: (target: Step) =>
        visit(
          target,
          target.id === focus?.id && focus?.index !== undefined ? target.ideas?.[focus.index] : undefined,
        ),
    }
  return (
    <Modal
      id="conversationMap"
      title="Карта беседы"
      close={close}
      tools={
        graph && (
          <>
            <span className="map-summary">
              {graph.title} · Вопросов {graph.turns.length} · Ответвлений {graph.branches.length} · Мыслей{' '}
              {graph.turns.reduce((n, t) => n + (t.ideas?.length ?? 0), 0)}
            </span>
            <div className="map-mode" role="group" aria-label="Вид карты">
              <button
                aria-pressed={!tree}
                onClick={() => {
                  showTree(false)
                  setHover(undefined)
                }}
              >
                Схема
              </button>
              <button
                aria-pressed={tree}
                onClick={() => showTree(true)}
                title={'Дерево 3D · ' + shortcut('T')}
                aria-keyshortcuts={shortcut('T')}
              >
                Дерево 3D
              </button>
            </div>
          </>
        )
      }
    >
      {graph && view && step && pinned ? (
        <>
          {graph.turns.length >= 2 && (
            <Reflection
              {...{ api, id, model, allowMultiple }}
              busy={extracting || analyzing || activity.length > 0}
              running={reflecting}
              setRunning={setReflecting}
              topics={themes?.groups}
              remaining={themes?.remaining ?? 0}
              lane={thematic ? pinned.lane : undefined}
              show={display}
              jump={(turn) => {
                select(turn)
                setJump((n) => n + 1)
              }}
              save={(topics) => {
                setGraph((g) => g && { ...g, topics })
                display(true)
              }}
            />
          )}
          <div className={tree ? 'map-layout map-tree' : 'map-layout'}>
            {tree ? (
              <Suspense fallback={<span role="status">Загружаю дерево…</span>}>
                <TreeCanvas
                  key={String(!!thematic) + jump}
                  {...view}
                  treeLayout={treeLayout}
                  ideaIndex={focus?.index}
                  chooseIdea={chooseIdea}
                  preview={preview}
                />
              </Suspense>
            ) : (
              <MapCanvas key={String(!!thematic) + jump} {...view} />
            )}
            <section className="map-detail" aria-label="Выбранный вопрос">
              <ExtractIdeas
                {...{ id, api, graph, model, allowMultiple, save }}
                selected={pinned}
                setExtracting={setExtracting}
                occupied={reflecting || analyzing || activity.length > 0}
                auto={autoAvailable ? autoIdeas : undefined}
                setAuto={threads.setAutoIdeas}
              />
              <div key={step.id} className="map-reader">
                <div className="map-label" data-tone={step.lane % 5}>
                  {step.topic && <strong>{step.topic} · </strong>}
                  {step.title}
                </div>
                <h3>{step.empty ? 'Ветка без вопросов' : step.question}</h3>
                {!!step.ideas?.length && (
                  <div className="idea-list">
                    <small>Мысли · {step.ideas.length}</small>
                    {step.ideas.map((idea, i) => (
                      <div key={i} ref={i === index ? ideaRow : undefined}>
                        <button
                          className="idea-row"
                          data-kind={idea.kind}
                          aria-pressed={i === index}
                          onClick={() => (i === index ? select(step.id) : chooseIdea(step, i))}
                        >
                          <span>{idea.kind === 'note' ? 'Моё' : 'Модель'}</span>
                          {idea.text}
                        </button>
                        {i === index && idea.text !== idea.quote && (
                          <blockquote className="idea-quote">{idea.quote}</blockquote>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {step.fork && (
                  <>
                    <small>
                      Из {step.fork.side === 'answer' ? 'ответа' : 'вопроса'} ·{' '}
                      {data?.nodes.get(step.id)?.depth}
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
                <button className="primary" onClick={() => visit(step, thought)}>
                  {step.empty ? 'Перейти в ветку' : thought ? 'К источнику' : 'Открыть в чате'} ↗
                </button>
                {!step.empty && (
                  <button onClick={() => fork(step, thought)}>
                    {thought ? 'Углубиться' : 'Создать ветку'}
                  </button>
                )}
              </div>
            </section>
          </div>
        </>
      ) : (
        <p role="status">{error || (graph ? 'Нет сохранённых вопросов.' : 'Загружаю вопросы…')}</p>
      )}
    </Modal>
  )
}
