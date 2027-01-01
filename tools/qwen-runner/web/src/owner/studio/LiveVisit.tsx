import { useEffect, useState } from 'react'
import { Modal } from '../../components/Modal'
import type { Graph, TraceEvent } from '../../api/studio'
import { Canvas } from './Canvas'
import type { OwnerApi } from '../../api/owner'
import type { CompanionResult, Visit } from '../../api/companion'
import { tr } from '../../i18n'
import { nodeTitle, portTitle } from './graph'

export function Path({ visits, model }: { visits: Visit[]; model?: boolean }) {
  return (
    <details className="lab-route">
      <summary>
        {tr('Путь по графу')} · {visits.length} · {model ? tr('Модель') : tr('Локальные правила')}
      </summary>
      {visits.map((v, i) => (
        <div key={i} title={v.nodeId}>
          <span>{nodeTitle(v.kind)}</span>
          <code>
            {portTitle(v.outcome)}
            {v.ms > 0 ? ' · ' + v.ms + ' ms' : ''}
          </code>
        </div>
      ))}
    </details>
  )
}
export function LiveVisit({ id, api }: { id: string; api: OwnerApi }) {
  const [open, expand] = useState(false)
  const [active, show] = useState<CompanionResult['progress']>()
  useEffect(() => {
    show(null)
    const controller = new AbortController()
    let timer: number
    async function poll() {
      try {
        const data = await api.call(
          '/studio',
          { action: 'companion', command: { op: 'progress', id } },
          controller.signal,
        )
        if (!controller.signal.aborted && 'progress' in data) show(data.progress)
      } catch {
        /* The owning request reports errors. */
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 750)
    }
    timer = window.setTimeout(poll, 250)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [id, api])
  if (!active) return null
  const graph: Graph = {
    format: 'kepos.trace/1',
    id: 'active',
    on: 'npc.turn',
    revision: active.revision,
    entry: active.entry,
    nodes: active.topology,
    budget: { steps: active.topology.length, modelCalls: 1 },
  }
  const events: TraceEvent[] = active.visits.map((v, i) => ({
    seq: i + 1,
    nodeId: v.nodeId,
    visit: 1,
    type: 'finished',
    outcome: v.outcome,
    next: active.visits[i + 1]?.nodeId ?? active.current,
  }))
  events.push({ seq: events.length + 1, nodeId: active.current, visit: 1, type: 'started' })
  return (
    <div className="lab-live" role="status">
      <small>
        v{active.revision} · {active.visits.map((v) => nodeTitle(v.kind)).join(' → ')} →{' '}
      </small>
      <strong>
        {nodeTitle('npc.decide')} · {active.current}
      </strong>
      <button type="button" onClick={() => expand(true)}>
        {tr('Открыть граф')}
      </button>
      {open && (
        <Modal
          id="currentCycle"
          title={tr('Цикл персонажа') + ' · v' + active.revision}
          close={() => expand(false)}
        >
          <Canvas graph={graph} events={events} cursor={events.length - 1} catalog={[]} select={() => {}} />
        </Modal>
      )}
    </div>
  )
}
