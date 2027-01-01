import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
  type Edge,
  type Node,
  type NodeProps,
  type XYPosition,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { Graph, GraphNode, NodeDefinition, TraceEvent } from '../../api/studio'
import { tr } from '../../i18n'
import { connect, nodeTitle, portTitle } from './graph'

type StepNode = Node<
  {
    step: GraphNode
    index: number
    entry: boolean
    chosen: boolean
    outputs: string[]
    active?: TraceEvent
    visits: number
    input: Position
    output: Position
  },
  'studio'
>

function Step({
  data: { step, index, entry, chosen, outputs, active, visits, input, output },
  isConnectable,
}: NodeProps<StepNode>) {
  const vertical = output === Position.Bottom
  return (
    <div
      className="sg-step"
      data-current={!!active}
      data-visited={!!visits}
      data-chosen={chosen}
      data-start={entry}
      data-side={output}
    >
      <Handle type="target" position={input} isConnectable={isConnectable} />
      <div className="sg-step-meta">
        <span>{String(index + 1).padStart(2, '0')}</span>
        <span>{entry ? tr('Вход') : step.kind}</span>
        {!!visits && <b>×{visits}</b>}
      </div>
      <strong>{nodeTitle(step.kind)}</strong>
      <div className="sg-ports">
        {outputs.map((name, i) => {
          const offset = ((i + 0.5) * 100) / outputs.length + '%'
          return (
            <div
              key={name}
              title={name + ' → ' + (step.next?.[name] ?? '—')}
              data-chosen={active?.outcome === name}
            >
              <span>{portTitle(name)}</span>
              <Handle
                type="source"
                position={output}
                isConnectable={isConnectable}
                id={name}
                style={vertical ? { left: offset } : { top: offset }}
                data-bound={!!step.next?.[name]}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}
const nodeTypes = { studio: Step }
type Props = {
  graph: Graph
  catalog: NodeDefinition[]
  selected?: string
  select: (id: string) => void
  change?: (graph: Graph) => void
  events?: TraceEvent[]
  cursor?: number
}
type Positions = Map<string, XYPosition>
const fit = { padding: { x: '5%', top: 20, bottom: 56 }, maxZoom: 1.12 } as const

// Layout belongs to this browser. Keep only the most recent arrangement per
// trigger, indexed by node kind and order. Never persist user prompts or IDs.
function layoutKey(graph: Graph) {
  return 'kepos.studio.layout.' + graph.on
}
function remember(graph: Graph, offsets: Positions) {
  try {
    if (!offsets.size) {
      localStorage.removeItem(layoutKey(graph))
      return
    }
    const points = graph.nodes.map((n) => {
      const point = offsets.get(n.id)
      return [n.kind, point?.x, point?.y]
    })
    localStorage.setItem(layoutKey(graph), JSON.stringify(points))
  } catch {
    /* Optional, including in browsers with storage disabled. */
  }
}
function restore(graph: Graph): Positions {
  try {
    const points = JSON.parse(localStorage.getItem(layoutKey(graph)) ?? '[]')
    if (
      Array.isArray(points) &&
      points.length === graph.nodes.length &&
      graph.nodes.every((n, i) => points[i]?.[0] === n.kind)
    ) {
      const offsets: Positions = new Map()
      graph.nodes.forEach(({ id }, i) => {
        const [, x, y] = points[i]
        if (Number.isFinite(x) && Number.isFinite(y)) offsets.set(id, { x, y })
      })
      return offsets
    }
  } catch {
    /* Damaged or unavailable layout. */
  }
  return new Map()
}
function diagram(graph: Graph) {
  const width = graph.nodes.length <= 4 ? 2 : 3
  return graph.nodes.map((step, i) => {
    const row = Math.floor(i / width),
      reverse = row % 2 === 1,
      col = i % width
    return {
      step,
      position: { x: (reverse ? width - 1 - col : col) * 302, y: row * 222 },
      input: col === 0 && i !== 0 ? Position.Top : reverse ? Position.Right : Position.Left,
      output: col === width - 1 ? Position.Bottom : reverse ? Position.Left : Position.Right,
    }
  })
}
function Board({ graph, catalog, selected, select, change, events, cursor }: Props) {
  const flow = useReactFlow<StepNode>()
  const viewport = useViewport()
  const [offsets, setOffsets] = useState<Positions>(() => restore(graph))
  const host = useRef<HTMLDivElement>(null)
  const identity = graph.nodes.map((n) => n.id).join('/')
  const active = events?.[cursor ?? -1]
  const { nodes, edges } = useMemo(() => {
    const trace = events?.slice(0, (cursor ?? -1) + 1) ?? []
    const links: Edge[] = []
    const tiles = diagram(graph).map(({ step, position, input, output }, index): StepNode => {
      const visits = trace.reduce((v, e) => (e.nodeId === step.id ? Math.max(v, e.visit) : v), 0)
      const outputs =
        catalog.find((c) => c.on === graph.on && c.kind === step.kind)?.outcomes ??
        Object.keys(step.next ?? {})
      for (const [name, target] of Object.entries(step.next ?? {})) {
        if (!graph.nodes.some((n) => n.id === target)) continue
        const seen = trace.some((e) => e.nodeId === step.id && e.next === target && e.outcome === name)
        const hot = active?.nodeId === step.id && active.outcome === name
        const focus = seen || hot || step.id === selected
        const color = hot || seen ? 'var(--curve)' : focus ? 'var(--accent)' : 'var(--soft)'
        links.push({
          id: step.id + '/' + name,
          source: step.id,
          target,
          sourceHandle: name,
          type: 'default',
          animated: !!hot,
          style: { stroke: color, strokeWidth: focus ? 2.1 : 1.55, opacity: focus ? 1 : 0.82 },
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
        })
      }
      return {
        id: step.id,
        type: 'studio',
        position: offsets.get(step.id) ?? position,
        ariaLabel: nodeTitle(step.kind) + ' · ' + step.id,
        data: {
          step,
          entry: step.id === graph.entry,
          chosen: step.id === selected,
          index,
          input,
          output,
          visits,
          active: active?.nodeId === step.id ? active : undefined,
          outputs,
        },
      }
    })
    return { nodes: tiles, edges: links }
  }, [graph, offsets, catalog, selected, events, cursor, active])
  useEffect(() => {
    const root = host.current
    if (!root) return
    const resize = new ResizeObserver(() => void flow.fitView(fit))
    resize.observe(root)
    return () => resize.disconnect()
  }, [flow, identity])
  return (
    <div className="sg-board" ref={host}>
      <ReactFlow<StepNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        nodesDraggable={!!change}
        nodesConnectable={!!change}
        proOptions={{ hideAttribution: true }}
        minZoom={0.12}
        maxZoom={2.2}
        fitView
        fitViewOptions={fit}
        onlyRenderVisibleElements={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        zoomOnDoubleClick={false}
        aria-label={tr('Граф агента')}
        onNodeClick={(_, n) => select(n.id)}
        onNodesChange={(changes) => {
          if (!change) return
          const positions = changes.getByType('position')
          if (!positions.length) return
          setOffsets((prev) => {
            const next = new Map(prev)
            for (const c of positions) if (c.type === 'position' && c.position) next.set(c.id, c.position)
            return next
          })
        }}
        onNodeDragStop={(_, n) => {
          if (change) remember(graph, new Map(offsets).set(n.id, n.position))
        }}
        onConnect={({ source, target, sourceHandle }) => {
          if (change && sourceHandle) {
            change(connect(graph, source, sourceHandle, target))
            select(source)
          }
        }}
      >
        <Background color="var(--line)" gap={20} size={1.3} />
      </ReactFlow>
      <div className="sg-zoom">
        <button aria-label={tr('Уменьшить')} onClick={() => void flow.zoomOut()}>
          −
        </button>
        <button onClick={() => void flow.fitView({ ...fit, duration: 200 })} title={tr('Вся карта')}>
          {Math.round(viewport.zoom * 100)}%
        </button>
        <button aria-label={tr('Увеличить')} onClick={() => void flow.zoomIn()}>
          +
        </button>
        {change && (
          <button
            onClick={() => {
              setOffsets(new Map())
              remember(graph, new Map())
              requestAnimationFrame(() => void flow.fitView({ ...fit, duration: 200 }))
            }}
          >
            {tr('Выровнять')}
          </button>
        )}
      </div>
    </div>
  )
}
export function Canvas(props: Props) {
  return (
    <ReactFlowProvider>
      <Board key={props.graph.on + '/' + props.graph.id} {...props} />
    </ReactFlowProvider>
  )
}
