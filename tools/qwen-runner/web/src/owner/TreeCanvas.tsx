import { useMemo, useState, useRef, useLayoutEffect } from 'react'
import { ancestry, type MapProps } from '../state/graph'
import { growTree } from '../state/growth'
import { attachView } from './treeView'
import './tree.css'

export default function TreeCanvas({ nodes, selected, current, select, visit }: MapProps) {
  const shoots = useMemo(() => [...growTree(nodes).values()], [nodes])
  const path = useMemo(() => ancestry(nodes, selected), [nodes, selected])
  const [hover, setHover] = useState<string>()
  const [zoom, setZoom] = useState(100)
  const svg = useRef<SVGSVGElement>(null)
  const controls = useRef<ReturnType<typeof attachView> | null>(null)
  const down = useRef<{ x: number; y: number } | null>(null)
  const index = shoots.findIndex((s) => s.step.id === selected)
  const questions = shoots.filter(({ step }) => !step.empty).length
  const preview = hover ? nodes.get(hover) : null

  useLayoutEffect(() => {
    const view = attachView(svg.current!, shoots, setZoom)
    controls.current = view
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) view.grow()
    return () => {
      view.dispose()
      controls.current = null
    }
  }, [shoots])

  function move(i: number) {
    const next = shoots[i]
    if (!next) return
    select(next.step.id)
    controls.current?.reveal(i)
  }

  return (
    <div className="tree-view">
      <svg
        ref={svg}
        tabIndex={0}
        role="group"
        aria-label="Кружок — вопрос, ответвление — созданная вручную ветка. Стрелки переключают вопросы, Enter открывает чат."
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') move(index + 1)
          else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') move(index - 1)
          else if (e.key === 'Enter') visit(shoots[index].step)
          else return
          e.preventDefault()
        }}
        onPointerDownCapture={(e) => {
          down.current = { x: e.clientX, y: e.clientY }
          setHover(undefined)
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
              data-fork={step.fork ? true : undefined}
              className={path.has(step.id) ? 'lit' : ''}
              pathLength="1"
            />
          ))}
        </g>
        <g className="tree-leaves">
          {shoots.map(({ step }, i) => (
            <g
              key={step.id}
              className={step.empty ? 'tree-bud' : 'tree-leaf'}
              role="button"
              aria-label={step.empty ? step.title + ' · Ветка без вопросов' : step.question}
              aria-pressed={selected === step.id}
              aria-current={step.id === current ? 'step' : undefined}
              onPointerEnter={(e) => {
                if (e.pointerType === 'mouse' && !e.buttons) setHover(step.id)
              }}
              onPointerLeave={() => setHover(undefined)}
              onClick={(e) => {
                if (down.current || !e.detail) select(step.id)
              }}
              onDoubleClick={() => visit(step)}
            >
              <circle className="leaf-target" r="13" fill="transparent" />
              {step.empty ? (
                <path d="M0 -5 L5 0 0 5 -5 0Z" fill="var(--bg)" stroke="currentColor" />
              ) : (
                <circle className="leaf-dot" r="4.5" />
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
        <button aria-label="Предыдущий вопрос" disabled={index === 0} onClick={() => move(index - 1)}>
          ‹
        </button>
        <span>
          {shoots[index].step.empty
            ? 'Пустая ветка'
            : String(index + 1).padStart(2, '0') + ' / ' + String(questions).padStart(2, '0')}
        </span>
        <button
          aria-label="Следующий вопрос"
          disabled={index === shoots.length - 1}
          onClick={() => move(index + 1)}
        >
          ›
        </button>
      </div>
      {preview && <div className="tree-preview">{preview.question}</div>}
      <div className="tree-actions">
        <button
          title="Показать рост дерева"
          aria-label="Показать рост дерева"
          onClick={() => controls.current?.grow()}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 2.5 13 8 4 13.5Z" stroke="currentColor" fill="none" strokeLinejoin="round" />
          </svg>
        </button>
        <button aria-label="Уменьшить" onClick={() => controls.current?.zoomBy(1 / 1.3)}>
          −
        </button>
        <button title="Сбросить вид" onClick={() => controls.current?.reset()}>
          {zoom}%
        </button>
        <button aria-label="Увеличить" onClick={() => controls.current?.zoomBy(1.3)}>
          +
        </button>
        <button aria-label="Сбросить вид" title="Сбросить вид" onClick={() => controls.current?.reset()}>
          ↺
        </button>
      </div>
      <span className="tree-hint">Кружок — вопрос · Линия — ветка</span>
    </div>
  )
}
