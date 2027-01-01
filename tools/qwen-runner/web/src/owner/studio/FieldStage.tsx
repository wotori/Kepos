import { useEffect, useRef, useState } from 'react'
import { useLab, Portrait } from './Lab'
import { tr } from '../../i18n'
import type { Actor, Gesture } from '../../api/field'

// This is the entire surface exposed to the optional Space renderer. In
// particular, never spread an owner response, observation or profile here.
export type Frame = {
  dark?: boolean
  preview?: boolean
  actors: {
    id: string
    name: string
    avatar: Actor['avatar']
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
  const { dark, files, attach: drop } = useLab()
  const [rejected, reject] = useState('')
  const sent = useRef(new Map<string, { file: File; avatar: string }>())
  const port = useRef<MessagePort | null>(null)
  const latest = useRef(props)
  latest.current = props
  useEffect(() => {
    port.current?.postMessage({ ...props.frame, dark })
  }, [props.frame, dark])
  useEffect(() => {
    const channel = port.current
    if (mode !== 'vrm' || !channel) return
    const present = new Set(props.frame.actors.map((a) => a.id))
    for (const id of sent.current.keys()) if (!present.has(id)) sent.current.delete(id)
    for (const { id, avatar } of props.frame.actors) {
      const previous = sent.current.get(id),
        file = files.get(id)
      if (!file) {
        if (previous) {
          sent.current.delete(id)
          channel.postMessage({ type: 'avatar', id, bytes: null })
        }
        continue
      }
      if (previous?.file === file && previous.avatar === avatar) continue
      const request = { file, avatar }
      reject('')
      sent.current.set(id, request)
      void file
        .arrayBuffer()
        .then((bytes) => {
          if (port.current === channel && sent.current.get(id) === request)
            channel.postMessage({ type: 'avatar', id, bytes }, [bytes])
        })
        .catch(() => {
          if (sent.current.get(id) === request) {
            reject(id)
            drop(id)
          }
        })
    }
  }, [mode, files, props.frame, drop])
  useEffect(
    () => () => {
      port.current?.close()
      port.current = null
      sent.current.clear()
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
    sent.current.clear()
    port.current = port1
    port1.onmessage = ({ data }) => {
      const { select, move, frame } = latest.current
      if (port.current !== port1) return
      if (data?.type === 'ready' && (data.mode === 'plan' || data.mode === 'vrm')) setMode(data.mode)
      if (data?.type === 'avatar' && data.ok === false && sent.current.has(data.id)) {
        reject(data.id)
        drop(data.id)
      }
      if (data?.type === 'error') setMode('local')
      if (data?.type === 'select' && frame.actors.some((a) => a.id === data.id)) select(data.id)
      if (data?.type === 'move' && Number.isFinite(data.x) && Number.isFinite(data.z)) move(data.x, data.z)
    }
    // The sandbox has a unique opaque origin. Only the addressed child
    // receives this capability. No global message listener accepts actions.
    win.postMessage({ type: 'kepos.field/1' }, '*', [port2])
    port1.postMessage({ ...latest.current.frame, dark })
  }
  return (
    <div className="sf-stage" data-mode={mode} data-night={dark}>
      {mode === 'local' ? (
        props.frame.preview ? (
          <Portrait avatar={props.frame.actors[0].avatar} />
        ) : (
          <Plan {...props} />
        )
      ) : (
        <iframe
          sandbox="allow-scripts"
          title={tr('Поле 3D')}
          src="/field/index.html"
          onLoad={(e) => attach(e.currentTarget.contentWindow)}
        />
      )}
      <div className="sf-help">
        {rejected && props.frame.actors.some((a) => a.id === rejected)
          ? tr('Не удалось открыть VRM. Восстановлен базовый облик.')
          : mode === 'loading'
            ? tr('Загрузка…')
            : mode === 'vrm'
              ? props.frame.preview
                ? tr('Тяните для вращения')
                : tr('Тяните для вращения · Двойное нажатие по полу — идти')
              : props.frame.preview
                ? tr('Для примерки в 3D выполните make kepos-space')
                : mode === 'plan' || document.documentElement.dataset.field
                  ? tr('Схема · Двойное нажатие — идти')
                  : tr('Схема · Двойное нажатие — идти · Для 3D выполните make kepos-space')}
      </div>
    </div>
  )
}
