import { useState } from 'react'
import { Modal } from '../../components/Modal'
import { tr } from '../../i18n'
import type { Graph } from '../../api/studio'
import type { Library } from './Lab'
import { graphKey } from './graph'
import { Editor } from './Editor'

/** One SDK graph editor. Personal assistant drafts stay in the surrounding workspace. */
export function CharacterGraph({
  initial,
  library,
  apply,
  close,
}: {
  initial: Graph
  library: Library
  apply: (v: Graph) => void
  close: () => void
}) {
  const [versions, history] = useState([initial])
  const [at, select] = useState(0)
  const [note, notify] = useState('')
  const graph = versions[at]
  const dirty = graphKey(graph) !== graphKey(initial)
  function change(next: Graph) {
    notify('')
    if (next.on !== 'npc.turn') return notify(tr('Здесь нужен граф персонажа.'))
    const saved = [...versions.slice(0, at + 1).slice(-39), next]
    history(saved)
    select(saved.length - 1)
  }
  function leave() {
    if (!dirty || window.confirm(tr('Отбросить несохранённый черновик?'))) close()
  }
  async function check(attach: boolean) {
    const next = {
      ...graph,
      revision: dirty ? Math.max(initial.revision, graph.revision) + 1 : graph.revision,
    }
    const ok = await library.refresh({ action: 'validate', graph: next })
    if (!ok) return notify(tr('Проверьте узлы и переходы графа.'))
    if (attach) apply(next)
    else notify(tr('Граф прошёл проверку.'))
  }
  return (
    <Modal id="characterGraph" title={tr('Цикл персонажа') + ' · v' + graph.revision} close={leave}>
      {note && (
        <div className="sg-notice" role="status">
          {note}
        </div>
      )}
      <Editor
        character
        data={library.data}
        graph={graph}
        change={change}
        replace={change}
        reset={() => change(initial)}
        dirty={dirty}
        error={notify}
        busy={library.busy}
        validate={() => void check(false)}
        publish={() => void check(true)}
        test={() => {}}
        undo={at > 0 ? () => select(at - 1) : undefined}
        redo={at + 1 < versions.length ? () => select(at + 1) : undefined}
      />
    </Modal>
  )
}
