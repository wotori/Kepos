import { tr, uiText } from '../i18n'
import { markerOf } from '../../../client/markers.mjs'
import { useMemo, useState, useRef, useLayoutEffect, type PointerEvent, type MouseEvent } from 'react'
import { ancestry, project, type MapProps, type Step, type TreePosition } from '../state/graph'
import { visualizers, type TreeLayout } from '../../../tree/visualizers'
import { inline, inlineText } from '../markdown/Inline'
import { attachView } from './treeView'
import { ActionGlyph, boltPath, completedAction } from './ExecutionBadge'
import './tree.css'

type LayoutChoice = readonly [TreeLayout, (layout: TreeLayout) => void]
type Props = MapProps & {
  treeLayout?: LayoutChoice
  ideaIndex?: number
  chooseIdea?: (step: Step, index: number) => void
  preview?: (step?: Step, index?: number) => void
}

// Keep the star in screen coordinates, like the dots. Its hit area is the
// same as the leaf it replaces, even while rotating the tree.
const star = 'M0 -7.5 2.1 -2.5 7.2 -2.2 3.1 1.1 4.4 6.1 0 3.3 -4.4 6.1 -3.1 1.1 -7.2 -2.2 -2.1 -2.5Z'

function short(text: string) {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > 23 ? clean.slice(0, 22).trimEnd() + '…' : clean
}

export default function TreeCanvas({
  nodes,
  placement,
  treeLayout,
  selected,
  current,
  select,
  visit,
  preview,
  chooseIdea,
  ideaIndex,
}: Props) {
  const renderer = visualizers.find((v) => v.id === treeLayout?.[0]) ?? visualizers[0]
  const shoots = useMemo(() => [...project(nodes, renderer.grow).values()], [nodes, renderer])
  const path = useMemo(() => ancestry(nodes, selected), [nodes, selected])
  const [hover, setHover] = useState<{ text: string; insight: boolean }>()
  const [zoom, setZoom] = useState(100)
  const svg = useRef<SVGSVGElement>(null)
  const controls = useRef<ReturnType<typeof attachView> | null>(null)
  const down = useRef<{ x: number; y: number } | null>(null)
  const index = shoots.findIndex((s) => s.step.id === selected)
  const questions = shoots.filter(({ step }) => !step.empty).length
  const active = shoots[index]
  const hasIdeas = shoots.some((shoot) => shoot.petioles.length > 0)
  const hasInsights = shoots.some(({ step }) => step.insights)
  const hasActions = shoots.some(({ step }) => completedAction(step.execution))
  const lastLayout = useRef<TreeLayout | undefined>(undefined)
  const position = useRef<TreePosition | undefined>(placement?.camera)
  const focus = useRef(selected)
  useLayoutEffect(() => {
    focus.current = selected
  }, [selected])

  useLayoutEffect(() => {
    if (!lastLayout.current) svg.current!.focus({ preventScroll: true })
    const view = attachView(svg.current!, shoots, setZoom, position.current)
    controls.current = view
    const layout = renderer.id
    if (!position.current && !matchMedia('(prefers-reduced-motion: reduce)').matches) view.grow()
    // Switching geometry can move a zoomed-in question outside the viewport.
    if (
      position.current &&
      (lastLayout.current
        ? lastLayout.current !== layout && position.current.zoom > 1
        : placement?.camera?.selected !== selected)
    )
      view.reveal(index, ideaIndex !== undefined && active.petioles[ideaIndex] ? ideaIndex : undefined)
    lastLayout.current = layout
    return () => {
      position.current = view.position()
      if (placement) placement.camera = { ...position.current, selected: focus.current }
      view.dispose()
      controls.current = null
    }
  }, [shoots, placement])

  // Reveal new selections, but don't undo a deliberate pan on return.
  const previousIdea = useRef(placement?.camera ? ideaIndex : undefined)
  useLayoutEffect(() => {
    const changed = previousIdea.current !== ideaIndex
    previousIdea.current = ideaIndex
    if (changed && ideaIndex !== undefined)
      controls.current?.reveal(index, active.petioles[ideaIndex] ? ideaIndex : undefined)
  }, [active, ideaIndex, index])
  function clear() {
    setHover(undefined)
    preview?.()
  }
  function interact(step: Step, i?: number) {
    return {
      onPointerEnter(e: PointerEvent) {
        if (e.pointerType !== 'mouse' || e.buttons) return
        const idea = i === undefined ? undefined : step.ideas?.[i]
        setHover({ text: idea?.text ?? step.question, insight: idea ? !!idea.insight : !!step.insights })
        preview?.(step, i)
      },
      onPointerLeave: clear,
      onClick(e: MouseEvent) {
        if (!down.current && e.detail) return
        if (i === undefined) select(step.id)
        else chooseIdea?.(step, i)
      },
    }
  }
  function moveIdea(direction: number) {
    const n = active.step.ideas?.length ?? 0
    if (!n) return
    const i = ((ideaIndex ?? (direction === 1 ? -1 : 0)) + direction + n) % n
    clear()
    chooseIdea?.(active.step, i)
  }
  function move(i: number) {
    const next = shoots[i]
    if (!next) return
    clear()
    select(next.step.id)
    controls.current?.reveal(i)
  }

  return (
    <div className="tree-view">
      <svg
        ref={svg}
        tabIndex={0}
        role="group"
        aria-label={
          uiText(renderer.label) +
          '. ' +
          uiText(renderer.legend) +
          '.' +
          ' ' +
          tr('Стрелки переключают вопросы, Shift и стрелки переключают листики. Enter открывает чат.')
        }
        onKeyDown={(e) => {
          if (e.shiftKey && e.key === 'ArrowRight') moveIdea(1)
          else if (e.shiftKey && e.key === 'ArrowLeft') moveIdea(-1)
          else if (e.key === 'ArrowUp' || e.key === 'ArrowRight') move(index + 1)
          else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') move(index - 1)
          else if (e.key === 'Enter') visit(shoots[index].step)
          else return
          e.preventDefault()
        }}
        onPointerDownCapture={(e) => {
          down.current = { x: e.clientX, y: e.clientY }
          clear()
        }}
        onPointerMoveCapture={(e) => {
          if (down.current && Math.hypot(e.clientX - down.current.x, e.clientY - down.current.y) > 5)
            down.current = null
        }}
        onPointerCancel={() => {
          down.current = null
        }}
      >
        <g className="tree-ground" aria-hidden="true">
          <path />
          <path />
          <path />
        </g>
        <g className="tree-lines" aria-hidden="true">
          {shoots.map(({ step }) => (
            <path
              key={step.id}
              data-branch={step.branch}
              data-insight={step.insights || undefined}
              data-fork={!step.topic && step.fork ? true : undefined}
              data-topic={step.topic}
              className={path.has(step.id) ? 'lit' : ''}
              pathLength="1"
            />
          ))}
        </g>
        {shoots.some((s) => s.twig) && (
          <g className="tree-twigs" aria-hidden="true">
            {shoots.map(
              ({ step, twig }) =>
                twig && (
                  <path
                    key={step.id}
                    data-insight={step.insights || undefined}
                    className={step.id === selected ? 'lit' : ''}
                    pathLength="1"
                  />
                ),
            )}
          </g>
        )}
        <g className="tree-strokes" aria-hidden="true">
          {shoots.map(({ step }) => (
            <path key={step.id} className="tree-segment" data-turn={step.id} {...interact(step)} />
          ))}
        </g>
        <g className="tree-ideas">
          {shoots.map(({ step, petioles }) =>
            petioles.map((_, i) => {
              const idea = step.ideas![i]
              const label = inlineText(idea.text)
              const marker = idea.kind === 'note' ? markerOf(idea) : undefined
              return (
                <g
                  key={step.id + ':' + i}
                  className="tree-idea"
                  data-turn={step.id}
                  data-index={i}
                  data-kind={idea.kind}
                  data-marker={marker}
                  data-insight={idea.insight || undefined}
                  data-active={step.id === selected || undefined}
                  role="button"
                  aria-label={
                    (idea.insight
                      ? tr('Инсайт ·') + ' '
                      : marker === 'note'
                        ? tr('Заметка ·') + ' '
                        : marker
                          ? tr('Мысль ·') + ' '
                          : tr('Тезис ·') + ' ') + label
                  }
                  aria-pressed={step.id === selected && ideaIndex === i}
                  {...interact(step, i)}
                >
                  <path className="idea-stalk" pathLength="1" />
                  <g className="idea-tip">
                    <circle className="idea-target" r="10" fill="transparent" />
                    {idea.insight ? (
                      <path className="idea-star" d={star} />
                    ) : marker === 'note' ? (
                      <rect className="idea-dot" x="-4" y="-4" width="8" height="8" rx="1.5" />
                    ) : (
                      <circle className="idea-dot" r="3.5" />
                    )}
                    <text y="4">{short(label)}</text>
                  </g>
                </g>
              )
            }),
          )}
        </g>
        <g className="tree-leaves">
          {shoots.map(({ step, petioles }, i) => (
            <g
              key={step.id}
              className={step.empty ? 'tree-bud' : 'tree-leaf'}
              role="button"
              data-insight={step.insights || undefined}
              data-action={completedAction(step.execution)}
              aria-label={
                step.empty
                  ? step.title + ' ' + tr('· Ветка без вопросов')
                  : (step.insights ? tr('Инсайт ·') + ' ' : '') +
                    (completedAction(step.execution) ? tr('Действие агента ·') + ' ' : '') +
                    step.question
              }
              aria-pressed={selected === step.id}
              aria-current={step.id === current ? 'step' : undefined}
              {...interact(step)}
              onDoubleClick={() => visit(step)}
            >
              <circle className="leaf-target" r="13" fill="transparent" />
              {step.empty ? (
                <path d="M0 -5 L5 0 0 5 -5 0Z" fill="var(--bg)" stroke="currentColor" />
              ) : step.insights && !petioles.length ? (
                <>
                  <path className="leaf-star" d={star} />
                  {completedAction(step.execution) && (
                    <path className="leaf-action" d={boltPath} transform="translate(-14,0)" />
                  )}
                </>
              ) : completedAction(step.execution) ? (
                <path className="leaf-action" d={boltPath} />
              ) : (
                <circle className="leaf-dot" r="4.5" />
              )}
              {step.topicEnd && (
                <text className="topic-tip" textAnchor="middle" y="-22">
                  {short(step.topic!)}
                </text>
              )}
              {selected === step.id && (
                <>
                  <circle className="leaf-ring" r="10" />
                  <text x="16" y="-8">
                    {step.empty ? '↳' : String(i + 1).padStart(2, '0')}
                  </text>
                </>
              )}
            </g>
          ))}
        </g>
      </svg>
      <div className="tree-status">
        <button aria-label={tr('Предыдущий вопрос')} disabled={index === 0} onClick={() => move(index - 1)}>
          ‹
        </button>
        <span>
          {shoots[index].step.empty
            ? tr('Пустая ветка')
            : String(index + 1).padStart(2, '0') + ' / ' + String(questions).padStart(2, '0')}
        </span>
        <button
          aria-label={tr('Следующий вопрос')}
          disabled={index === shoots.length - 1}
          onClick={() => move(index + 1)}
        >
          ›
        </button>
        {treeLayout && (
          <div className="tree-layout" role="group" aria-label={tr('Форма дерева')}>
            {visualizers.map((v) => (
              <button
                type="button"
                key={v.id}
                aria-pressed={renderer.id === v.id}
                title={uiText(v.hint)}
                onClick={() => treeLayout[1](v.id)}
              >
                {uiText(v.label)}
              </button>
            ))}
          </div>
        )}
      </div>
      {hover && (
        <div className="tree-preview">
          {hover.insight && <span className="insight-key">{tr('★ Инсайт ·') + ' '}</span>}
          {inline(hover.text)}
        </div>
      )}
      <div className="tree-actions">
        <button
          title={tr('Показать рост дерева')}
          aria-label={tr('Показать рост дерева')}
          onClick={() => controls.current?.grow()}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 2.5 13 8 4 13.5Z" stroke="currentColor" fill="none" strokeLinejoin="round" />
          </svg>
        </button>
        <button aria-label={tr('Уменьшить')} onClick={() => controls.current?.zoomBy(1 / 1.3)}>
          −
        </button>
        <button title={tr('Сбросить вид')} onClick={() => controls.current?.reset()}>
          {zoom}%
        </button>
        <button aria-label={tr('Увеличить')} onClick={() => controls.current?.zoomBy(1.3)}>
          +
        </button>
        <button
          aria-label={tr('Сбросить вид')}
          title={tr('Сбросить вид')}
          onClick={() => controls.current?.reset()}
        >
          ↺
        </button>
      </div>
      <span className="tree-hint">
        {active.step.topic
          ? tr('Ветка — тема · Точка — вопрос')
          : hasIdeas
            ? tr('● Мысль · ■ Заметка · ○ Тезис')
            : uiText(renderer.legend)}
        {hasInsights && <span className="insight-key">{tr('★ Инсайт')}</span>}
        {hasActions && (
          <span className="tree-action-key">
            <ActionGlyph />
            {' ' + tr('Агент')}
          </span>
        )}
      </span>
    </div>
  )
}
