import { useEffect, useRef, useState } from 'react'
import { tr } from '../../i18n'
import type { Gesture } from '../../api/field'

// This is the entire surface exposed to the optional Space renderer. In
// particular, never spread an owner response, observation or profile here.
export type Frame = {
  actors: {
    id: string
    name: string
    avatar: string
    x: number
    z: number
    yaw: number
    gesture: Gesture
    cue: number
    speech?: string
  }[]
  selected: string
  focus: number
}
type Props = { frame: Frame; select: (id: string) => void; move: (x: number, z: number) => void }

function Plan({ frame, select, move }: Props) {
  const centre = frame.actors.find((a) => a.id === frame.selected)!
  const span = Math.max(5, ...frame.actors.map((a) => Math.hypot(a.x - centre.x, a.z - centre.z) * 1.25))
  return (
    <div
      className="sf-plan"
      onDoubleClick={(e) => {
        if (e.target !== e.currentTarget) return
        const box = e.currentTarget.getBoundingClientRect()
        move(
          centre.x + span * 2 * ((e.clientX - box.left) / box.width - 0.5),
          centre.z + span * 2 * ((e.clientY - box.top) / box.height - 0.5),
        )
      }}
    >
      {frame.actors.map((a) => (
        <button
          key={a.id}
          aria-pressed={a.id === frame.selected}
          style={{
            left: 50 + ((a.x - centre.x) * 50) / span + '%',
            top: 50 + ((a.z - centre.z) * 50) / span + '%',
          }}
          onClick={() => select(a.id)}
        >
          {a.name}
        </button>
      ))}
    </div>
  )
}

export function FieldStage(props: Props) {
  const [mode, setMode] = useState<'loading' | 'vrm' | 'plan' | 'local'>(() =>
    document.documentElement.dataset.field === 'true' ? 'loading' : 'local',
  )
  const port = useRef<MessagePort | null>(null)
  const latest = useRef(props)
  latest.current = props
  useEffect(() => {
    port.current?.postMessage(props.frame)
  }, [props.frame])
  useEffect(
    () => () => {
      port.current?.close()
    },
    [],
  )
  useEffect(() => {
    if (mode !== 'loading') return
    const id = setTimeout(() => setMode('local'), 15000)
    return () => clearTimeout(id)
  }, [mode])
  function attach(win: Window | null) {
    if (!win) return
    port.current?.close()
    const { port1, port2 } = new MessageChannel()
    port.current = port1
    port1.onmessage = ({ data }) => {
      const { select, move, frame } = latest.current
      if (port.current !== port1) return
      if (data?.type === 'ready' && (data.mode === 'plan' || data.mode === 'vrm')) setMode(data.mode)
      if (data?.type === 'error') setMode('local')
      if (data?.type === 'select' && frame.actors.some((a) => a.id === data.id)) select(data.id)
      if (data?.type === 'move' && Number.isFinite(data.x) && Number.isFinite(data.z)) move(data.x, data.z)
    }
    // The sandbox has a unique opaque origin. Only the addressed child
    // receives this capability. No global message listener accepts actions.
    win.postMessage({ type: 'kepos.field/1' }, '*', [port2])
    port1.postMessage(latest.current.frame)
  }
  return (
    <div className="sf-stage" data-mode={mode}>
      {mode === 'local' ? (
        <Plan {...props} />
      ) : (
        <iframe
          sandbox="allow-scripts"
          title={tr('Поле 3D')}
          src="/field/index.html"
          onLoad={(e) => attach(e.currentTarget.contentWindow)}
        />
      )}
      <div className="sf-help">
        {mode === 'loading'
          ? tr('Загрузка…')
          : mode === 'vrm'
            ? tr('Тяните для вращения · Двойное нажатие по полу — идти')
            : mode === 'plan' || document.documentElement.dataset.field
              ? tr('Схема · Двойное нажатие — идти')
              : tr('Схема · Двойное нажатие — идти · Для 3D выполните make kepos-space')}
      </div>
    </div>
  )
}
