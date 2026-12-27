import { useMemo, useRef, useLayoutEffect } from 'react'
import {
  Background,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
  type Node,
  type NodeProps,
  type BuiltInEdge,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { ancestry, type Step } from '../state/graph'

type Props = {
  nodes: Map<string, Step>
  current?: string
  selected: string
  select: (id: string) => void
  visit: (step: Step) => void
}
type QuestionNode = Node<{ step: Step; active: boolean; here: boolean }, 'question'>
const width = 244,
  height = 102
const position = (step: Step) => ({ x: step.lane * 288, y: step.depth * 158 })

function Question({ data: { step, active, here } }: NodeProps<QuestionNode>) {
  return (
    <>
      <Handle isConnectable={false} type="target" position={Position.Top} />
      <button
        className="map-step"
        data-tone={step.lane % 5}
        aria-pressed={active}
        aria-current={here ? 'step' : undefined}
        title={step.question}
      >
        <span className="map-index">
          {String(step.depth + 1).padStart(2, '0')}
          <span>{step.title}</span>
          {here && <i aria-label="Открыто в чате" />}
        </span>
        <span className="map-text">{step.question}</span>
      </button>
      <Handle isConnectable={false} type="source" position={Position.Bottom} />
    </>
  )
}
const nodeTypes = { question: Question }

function ZoomTools({ selected }: { selected: Step }) {
  const { zoom } = useViewport()
  const flow = useReactFlow()
  function center() {
    const { x, y } = position(selected)
    void flow.setCenter(x + width / 2, y + height / 2, { zoom: 1 })
  }
  return (
    <div className="map-tools">
      <button aria-label="Уменьшить" onClick={() => void flow.zoomOut()}>
        −
      </button>
      <button title="Масштаб 100%" onClick={() => void flow.zoomTo(1)}>
        {Math.round(zoom * 100)}%
      </button>
      <button aria-label="Увеличить" onClick={() => void flow.zoomIn()}>
        +
      </button>
      <button onClick={() => void flow.fitView({ padding: 0.08, maxZoom: 1 })}>Вся карта</button>
      <button title="Показать выбранный вопрос" onClick={center}>
        К вопросу
      </button>
    </div>
  )
}

function Canvas({ nodes, current, selected, select, visit }: Props) {
  const { setViewport, viewportInitialized, setCenter } = useReactFlow()
  const host = useRef<HTMLDivElement>(null)
  const focus = useRef(selected)
  useLayoutEffect(() => {
    focus.current = selected
  }, [selected])
  const steps = useMemo(() => [...nodes.values()], [nodes])
  const ordered = useMemo(() => [...steps].sort((a, b) => a.lane - b.lane || a.depth - b.depth), [steps])
  const cards = useMemo(
    () =>
      steps.map((step): QuestionNode => ({
        id: step.id,
        type: 'question',
        position: position(step),
        width,
        height,
        data: { step, active: step.id === selected, here: step.id === current },
      })),
    [steps, current, selected],
  )
  const edges = useMemo(() => {
    const path = ancestry(nodes, selected)
    const result: BuiltInEdge[] = []
    for (const step of steps) {
      if (!step.parent) continue
      const traced = path.has(step.id)
      result.push({
        id: step.id,
        source: step.parent,
        target: step.id,
        type: 'smoothstep',
        pathOptions: { borderRadius: 12 },
        zIndex: traced ? 1 : 0,
        style: { stroke: traced ? 'var(--accent)' : 'var(--soft)', strokeWidth: 2.5 },
      })
    }
    return result
  }, [steps, nodes, selected])

  // Start large histories at reading size. Fit smaller trees in one view.
  useLayoutEffect(() => {
    if (!viewportInitialized) return
    const element = host.current!
    const w = steps.reduce((m, s) => Math.max(m, position(s).x + width), 0)
    const h = steps.reduce((m, s) => Math.max(m, position(s).y + height), 0)
    const observer = new ResizeObserver(() => {
      const { clientWidth: vw, clientHeight: vh } = element
      const fit = Math.min(1, (vw - 48) / w, (vh - 54) / h)
      const { x, y } = position(nodes.get(focus.current)!)
      void setViewport(
        fit >= 0.72
          ? { x: (vw - w * fit) / 2, y: (vh - h * fit) / 2, zoom: fit }
          : { x: (vw - width) / 2 - x, y: (vh - height) / 2 - y, zoom: 1 },
      )
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [nodes, steps, setViewport, viewportInitialized])

  return (
    <div className="map-canvas">
      {steps.length > 10 && (
        <select
          className="map-jump"
          aria-label="Перейти к вопросу"
          value={selected}
          onChange={(e) => {
            const step = nodes.get(e.target.value)!
            select(step.id)
            const { x, y } = position(step)
            void setCenter(x + width / 2, y + height / 2, { zoom: 1 })
          }}
        >
          {ordered.map((step) => (
            <option key={step.id} value={step.id}>
              {step.title} · {step.depth + 1}. {step.question.slice(0, 100)}
            </option>
          ))}
        </select>
      )}
      <div ref={host} className="map-viewport">
        <ReactFlow
          nodes={cards}
          edges={edges}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          deleteKeyCode={null}
          zoomOnDoubleClick={false}
          minZoom={0.001}
          maxZoom={2}
          onlyRenderVisibleElements={nodes.size > 100}
          onNodeClick={(_, node) => select(node.id)}
          onNodeDoubleClick={(_, node) => visit(node.data.step)}
          aria-label="Карта вопросов"
        >
          <Background color="var(--line)" gap={20} size={1} />
        </ReactFlow>
      </div>
      <ZoomTools selected={nodes.get(selected)!} />
    </div>
  )
}

export function MapCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  )
}
