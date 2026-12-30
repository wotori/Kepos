import { tr } from '../i18n'
import { markerOf } from '../../../client/markers.mjs'
import { PruneButton } from './PruneButton'
import { DeleteTurnButton } from './DeleteTurnButton'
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
import { inline } from '../markdown/Inline'
import { Markdown, QuotedMarkdown, Visuals } from '../markdown/Markdown'
import { Modal } from '../components/Modal'
import { byTopic, layout, type MapFocus, type MapView, type Step } from '../state/graph'
import type { Threads } from '../state/threads'
import type { Actions } from './Editor'
import type { Navigation } from './Feed'
import type { TreeLayout } from '../../../tree/visualizers'
import { MapCanvas } from './MapCanvas'
import { ExecutionBadge } from './ExecutionBadge'
import { shortcut, useShortcut } from './shortcuts'
import { Reflection } from './Reflection'
import { ExtractIdeas } from './ExtractIdeas'
import './conversation-map.css'
import './map-insights.css'

const TreeCanvas = lazy(() => import('./TreeCanvas'))

type Props = {
  initialTree: boolean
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
// Manual notes precede the saved model results and can be added or deleted.
// Identify notes individually and count immutable model results from the end.
function ideaKey({ ideas }: Step, index?: number) {
  if (index === undefined || !ideas?.[index]) return
  const thought = ideas[index]
  return thought.kind === 'note' ? 'note:' + thought.noteId : 'model:' + (ideas.length - index)
}

function source(step: Step, thought?: Thought): Anchor {
  return thought
    ? { at: step.id, side: thought.side, start: thought.start, quote: thought.quote }
    : { at: step.id, side: 'question', start: 0, quote: step.question.slice(0, 2000) }
}

function MapQuestionHeader({
  step,
  chat,
  threads,
  actions,
  preview,
  disabled,
  after,
}: Pick<Props, 'chat' | 'threads' | 'actions'> & {
  step: Step
  preview: boolean
  disabled: boolean
  after: (last: boolean) => void
}) {
  const [message, notice] = useState('')
  const [loading, setLoading] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function remove() {
    const request = new AbortController()
    pending.current = request
    setLoading(true)
    notice('')
    try {
      // The map counts nested comments but only includes some of their IDs.
      // Confirm against the complete path without switching the open chat.
      const source =
        step.branch === chat.branch
          ? chat
          : await threads.api.call('/read', { id: chat.id, branch: step.branch }, request.signal)
      if (request.signal.aborted) return
      if (
        source.id !== chat.id ||
        source.branch !== step.branch ||
        !source.turns.some(
          (t) => t.id === step.id && t.branch === step.branch && t.question === step.question,
        ) ||
        source.notes.filter((n) => n.at === step.id).length !== step.notes
      ) {
        return notice(
          tr('Беседа или заметки изменились. Откройте беседу заново и проверьте, что нужно удалить.'),
        )
      }
      actions.removeTurn(step.id, { chat: source, notice, after })
    } catch (error) {
      if (!request.signal.aborted) notice(describe(error))
    } finally {
      if (!request.signal.aborted) setLoading(false)
    }
  }
  return (
    <>
      <div className="map-question-header">
        <div className="map-label" data-tone={step.lane % 5}>
          {step.topic && <strong>{step.topic} · </strong>}
          {step.title}
        </div>
        {!step.empty && !preview && <DeleteTurnButton disabled={disabled || loading} onClick={remove} />}
      </div>
      {message && (
        <div className="map-turn-notice" role="status">
          {message}
        </div>
      )}
    </>
  )
}

export default function ConversationMap({
  initialTree,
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
  const place = useMemo<MapView>(
    () => threads.mapViews.get(id) ?? { original: {}, topics: {} },
    [threads, id],
  )
  const treeLayout = useState<TreeLayout>(place.layout ?? chat.treeView?.layout ?? 'lines')
  const [tree, showTree] = useState(initialTree || (place.tree ?? !!chat.treeView))
  useShortcut('T', () => (tree ? close() : showTree(true)), 'conversationMap')
  const [reflected, setReflected] = useState(place.reflected ?? chat.treeView?.structure === 'topics')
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
  const [focus, setFocus] = useState<MapFocus | undefined>(place.focus)
  const [hover, setHover] = useState<{ id: string; index?: number }>()
  const preview = useCallback(
    (step?: Step, index?: number) => setHover(step ? { id: step.id, index } : undefined),
    [],
  )
  const select = useCallback((id: string) => {
    setFocus({ id })
    setHover(undefined)
  }, [])
  const chooseIdea = useCallback((step: Step, index: number) => {
    setFocus({ id: step.id, idea: ideaKey(step, index) })
    setHover(undefined)
  }, [])

  useEffect(() => {
    if (!id) return
    let active = true
    api.call('/graph', { id, withThoughts: true }).then(
      (data) => {
        if (active) setGraph(data)
      },
      (e) => {
        if (active) {
          setGraph(undefined)
          setError(describe(e))
        }
      },
    )
    return () => {
      active = false
    }
  }, [api, id, ideaRevision, chat.turns.length, chat.branches.length])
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
  const pinned =
    nodes?.get(focus?.id ?? '') ??
    nodes?.get(here ?? '') ??
    nodes?.get(tail ?? '') ??
    nodes?.values().next().value
  const hovered = tree && hover ? nodes?.get(hover.id) : undefined
  const step = hovered ?? pinned
  const match =
    pinned && pinned.id === focus?.id && focus.idea
      ? pinned.ideas?.findIndex((_, i) => ideaKey(pinned, i) === focus.idea)
      : undefined
  const ideaIndex = match === -1 ? undefined : match
  const index = hovered ? hover?.index : ideaIndex
  const thought = index === undefined ? undefined : step?.ideas?.[index]
  const readerRef = useRef<HTMLDivElement>(null)
  const ideaRow = useRef<HTMLDivElement>(null)
  const [layoutId] = treeLayout
  useLayoutEffect(() => {
    if (!pinned) return
    const idea = ideaKey(pinned, ideaIndex)
    if (place.focus?.id !== pinned.id || place.focus.idea !== idea) place.scroll = undefined
    place.focus = { id: pinned.id, idea }
    place.tree = tree
    place.layout = layoutId
    place.reflected = !!thematic
    threads.mapViews.set(id, place)
  }, [threads, id, place, pinned, ideaIndex, tree, layoutId, thematic])

  useLayoutEffect(() => {
    if (!hovered && readerRef.current) readerRef.current.scrollTop = place.scroll ?? 0
  }, [place, pinned?.id, hovered])

  useLayoutEffect(() => {
    const row = ideaRow.current
    const reader = readerRef.current
    if (!row || !reader || (!hovered && place.scroll !== undefined)) return
    const observer = new ResizeObserver(() => row.scrollIntoView({ block: 'nearest' }))
    observer.observe(reader)
    return () => observer.disconnect()
  }, [step?.id, index, hovered, place])
  async function visit(target: Step, selectedIdea?: number) {
    const idea = selectedIdea === undefined ? undefined : target.ideas?.[selectedIdea]
    if (place.focus?.id !== target.id) place.scroll = undefined
    place.focus = { id: target.id, idea: ideaKey(target, selectedIdea) }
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
      placement: thematic ? place.topics : place.original,
      selected: pinned.id,
      current: here,
      select,
      visit: (target: Step) => visit(target, target.id === pinned.id ? ideaIndex : undefined),
    }
  return (
    <Modal
      id="conversationMap"
      title={tr('Карта беседы')}
      close={close}
      tools={
        graph && (
          <>
            <span className="map-summary">
              {graph.title}
              {' ' + tr('· Вопросов') + ' '}
              {graph.turns.length}
              {' ' + tr('· Ответвлений') + ' '}
              {graph.branches.length}
              {' ' + tr('· Листьев')} {graph.turns.reduce((n, t) => n + (t.ideas?.length ?? 0), 0)}
            </span>
            <div className="map-mode" role="group" aria-label={tr('Вид карты')}>
              <button
                aria-pressed={!tree}
                onClick={() => {
                  showTree(false)
                  setHover(undefined)
                }}
              >
                {tr('Схема')}
              </button>
              <button
                aria-pressed={tree}
                onClick={() => showTree(true)}
                title={tr('Дерево 3D ·') + ' ' + shortcut('T')}
                aria-keyshortcuts={shortcut('T')}
              >
                {tr('Дерево 3D')}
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
              remaining={themes?.remaining ?? graph.turns.length}
              lane={thematic ? pinned.lane : undefined}
              show={display}
              jump={(turn) => {
                select(turn)
                place.topics = {}
                setJump((n) => n + 1)
              }}
              save={(topics) => {
                place.topics = {}
                setJump((n) => n + 1)
                setGraph((g) => g && { ...g, topics })
                void threads.refresh()
                display(true)
              }}
            />
          )}
          <div className={tree ? 'map-layout map-tree' : 'map-layout'}>
            {tree ? (
              <Suspense fallback={<span role="status">{tr('Загружаю дерево…')}</span>}>
                <TreeCanvas
                  key={String(!!thematic) + jump}
                  {...view}
                  treeLayout={treeLayout}
                  ideaIndex={ideaIndex}
                  chooseIdea={chooseIdea}
                  preview={preview}
                />
              </Suspense>
            ) : (
              <MapCanvas key={String(!!thematic) + jump} {...view} />
            )}
            <section className="map-detail" aria-label={tr('Выбранный вопрос')}>
              <ExtractIdeas
                {...{ id, api, graph, model, allowMultiple, save }}
                selected={pinned}
                setExtracting={setExtracting}
                occupied={reflecting || analyzing || activity.length > 0}
                auto={autoAvailable ? autoIdeas : undefined}
                setAuto={threads.setAutoIdeas}
              />
              <div
                key={step.id}
                ref={readerRef}
                className="map-reader"
                onScroll={(event) => {
                  if (!hovered) place.scroll = event.currentTarget.scrollTop
                }}
              >
                <MapQuestionHeader
                  {...{ step, chat, threads, actions }}
                  preview={!!hovered}
                  disabled={extracting || reflecting || analyzing || !!activity.length}
                  after={(last) => {
                    if (last) return close()
                    const path = graph.turns.filter((t) => t.branch === step.branch)
                    const i = path.findIndex((t) => t.id === step.id)
                    select(path[i + 1]?.id ?? path[i - 1]?.id ?? 'empty:' + step.branch)
                  }}
                />
                <ExecutionBadge execution={step.execution} />
                <h3>{step.empty ? tr('Ветка без вопросов') : inline(step.question)}</h3>
                {!!step.ideas?.length && (
                  <div className="idea-list">
                    <small>
                      {tr('Листья ·') + ' '}
                      {step.ideas.length}
                    </small>
                    {step.ideas.map((idea, i) => (
                      <div key={i} ref={i === index ? ideaRow : undefined}>
                        <button
                          className="idea-row"
                          data-kind={idea.kind}
                          data-insight={idea.insight || undefined}
                          data-marker={idea.kind === 'note' ? markerOf(idea) : undefined}
                          aria-pressed={i === index}
                          onClick={() => (i === index ? select(step.id) : chooseIdea(step, i))}
                        >
                          <span className="idea-kind">
                            {idea.insight
                              ? tr('★ Инсайт')
                              : idea.kind === 'model'
                                ? tr('Тезис модели')
                                : markerOf(idea) === 'note'
                                  ? tr('Заметка')
                                  : tr('Мысль')}{' '}
                          </span>
                          {inline(idea.text)}
                        </button>
                        {i === index && idea.text !== idea.quote && (
                          <blockquote className="idea-quote">
                            <QuotedMarkdown text={idea.quote} />
                          </blockquote>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {step.fork && (
                  <>
                    <small>
                      {tr('Из') + ' '}
                      {step.fork.side === 'answer' ? tr('ответа') : tr('вопроса')} ·{' '}
                      {data?.nodes.get(step.id)?.depth}
                    </small>
                    <blockquote>
                      <QuotedMarkdown text={step.fork.quote} />
                    </blockquote>
                  </>
                )}
                {step.preview && (
                  <>
                    <small>{tr('Начало ответа')}</small>
                    <div className="map-answer">
                      <Visuals.Provider value={null}>
                        <Markdown text={step.preview} />
                      </Visuals.Provider>
                    </div>
                  </>
                )}
                {step.notes > 0 && (
                  <small>
                    {tr('Заметок ·') + ' '}
                    {step.notes}
                  </small>
                )}
              </div>
              <div className="map-actions">
                <button className="primary" onClick={() => visit(step, index)}>
                  {step.empty ? tr('Перейти в ветку') : thought ? tr('К источнику') : tr('Открыть в чате')} ↗
                </button>
                {!step.empty && (
                  <button onClick={() => fork(step, thought)}>
                    {thought ? tr('Углубиться') : tr('Создать ветку')}
                  </button>
                )}
                {!thematic && !hovered && (
                  <PruneButton
                    id={id}
                    branch={pinned.branch}
                    prune={actions.prune}
                    disabled={extracting || reflecting || analyzing || !!activity.length}
                    after={() => {
                      const fork = graph.branches.find((b) => b.id === pinned.branch)
                      if (fork) select(fork.at)
                    }}
                  />
                )}
              </div>
            </section>
          </div>
        </>
      ) : (
        <p role="status">{error || (graph ? tr('Нет сохранённых вопросов.') : tr('Загружаю вопросы…'))}</p>
      )}
    </Modal>
  )
}
