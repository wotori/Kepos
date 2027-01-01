import { useEffect, useRef, useState } from 'react'
import type { LifeEvent, LifeRequest, LifeSession, LifeSnapshot } from '../../api/life'
import type { OwnerApi } from '../../api/owner'
import { describe, RequestError } from '../../api/transport'
import { tr } from '../../i18n'
import { companionProblem } from './Companions'
import type { Frame } from './FieldStage'

type Mode = 'manual' | 'setup' | 'archive'
type Command = Exclude<LifeRequest, { action: 'list' | 'status' }>

export function active(run: LifeSession) {
  return run.status === 'running' || run.status === 'paused'
}

export function unsettled(run: LifeSession) {
  return active(run) || !!run.acting
}

function problem(code: string) {
  switch (code) {
    case 'busy':
      return tr('Сначала завершите текущий эксперимент.')
    case 'invalid':
      return tr('Проверьте участников, модели и ограничения.')
    case 'limit':
      return tr('Проверьте место в каталоге спутников и в записях экспериментов.')
    case 'revision':
      return tr('Состояние эксперимента изменилось. Обновите данные.')
    default:
      return companionProblem(code)
  }
}

async function read(api: OwnerApi, request: LifeRequest, signal: AbortSignal) {
  const result = await api.call('/studio', { action: 'companion', command: { op: 'life', request } }, signal)
  signal.throwIfAborted()
  if ('issue' in result) throw Error(problem(result.issue))
  if (!('life' in result) || !result.life) throw Error(tr('Запуск недоступен.'))
  return result.life
}

// The server owns the clock. Opening or scrolling a recording can only
// request saved events, never advance an agent or reuse model credentials.
export function useLife(api: OwnerApi) {
  const [mode, show] = useState<Mode>('manual')
  const [id, watch] = useState('')
  const [runs, setRuns] = useState<LifeSession[]>([])
  const [feed, update] = useState<{ id: string; events: LifeEvent[] }>({ id: '', events: [] })
  const [pending, setPending] = useState(false)
  const [error, fail] = useState('')
  const [syncError, warn] = useState('')
  const [version, refresh] = useState(0)
  const [playing, play] = useState(false)
  const [branching, branch] = useState(false)
  const [cursor, seek] = useState<number>()
  const polling = useRef<AbortController | null>(null)
  const sending = useRef<AbortController | null>(null)
  const events = feed.id === id ? feed.events : []
  const current = runs.find((s) => s.id === id)
  const ongoing = runs.find(unsettled)
  const position = Math.min(cursor ?? events.length - 1, events.length - 1)
  const event = events[position]

  function go(tab: Mode, next = '') {
    polling.current?.abort()
    show(tab)
    branch(false)
    watch(next)
    seek(undefined)
    play(false)
    fail('')
    warn('')
    refresh((v) => v + 1)
  }
  function jump(index?: number) {
    play(false)
    seek(index)
  }
  function toggle() {
    if (!playing && position >= events.length - 1) seek(0)
    play(!playing)
  }
  useEffect(() => {
    if (!playing) return
    if (position >= events.length - 1) {
      play(false)
      return
    }
    const timer = setTimeout(() => seek(position + 1), 2000)
    return () => clearTimeout(timer)
  }, [playing, position, events.length])

  const tail = useRef(0)
  tail.current = events.at(-1)?.seq ?? 0
  useEffect(() => {
    if (pending) return
    let after = tail.current
    const controller = new AbortController()
    polling.current = controller
    const { signal } = controller
    let timer: number | undefined
    let reading = false
    async function poll() {
      if (reading || signal.aborted || document.hidden) return
      clearTimeout(timer)
      reading = true
      try {
        const snap = await read(api, id ? { action: 'status', id, after } : { action: 'list' }, signal)
        if (signal.aborted) return
        setRuns(snap.sessions)
        if (id) {
          if (snap.current?.id !== id) throw Error(tr('Запуск недоступен.'))
          if (snap.events.length) {
            after = snap.events.at(-1)!.seq
            update((prev) => ({
              id,
              events:
                prev.id === id
                  ? [...prev.events, ...snap.events.filter((e) => e.seq > (prev.events.at(-1)?.seq ?? 0))]
                  : snap.events,
            }))
          } else if (after < snap.current.seq) throw Error(tr('Запуск недоступен.'))
        }
        warn('')
        const more = id && after < (snap.current?.seq ?? 0)
        if (more || snap.sessions.some(unsettled))
          timer = window.setTimeout(poll, more ? 0 : id ? 1100 : 5000)
      } catch (e) {
        if (signal.aborted) return
        warn(describe(e))
        // Retrying reads is safe. Never retry a mutation that might have reached the server.
        if (e instanceof RequestError && (e.status === 0 || e.status >= 500)) {
          timer = window.setTimeout(poll, 5000)
        }
      } finally {
        reading = false
      }
    }
    void poll()
    document.addEventListener('visibilitychange', poll)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [api, id, pending, version])

  useEffect(() => () => sending.current?.abort(), [])
  async function send(command: Command) {
    if (sending.current) return false
    polling.current?.abort()
    const controller = new AbortController()
    sending.current = controller
    setPending(true)
    fail('')
    try {
      const result = await read(api, command, controller.signal)
      setRuns(result.sessions)
      if (command.action === 'remove') {
        update({ id: '', events: [] })
        go('archive')
      }
      if (command.action === 'start' || command.action === 'fork') {
        if (!result.current) throw Error(tr('Запуск недоступен.'))
        go('archive', result.current.id)
      }
      jump()
      return true
    } catch (e) {
      if (!controller.signal.aborted) fail(describe(e))
      return false
    } finally {
      sending.current = null
      setPending(false)
      refresh((n) => n + 1)
    }
  }

  return {
    mode,
    id,
    current,
    runs,
    ongoing,
    events,
    event,
    position,
    following: cursor === undefined,
    playing,
    branching,
    branch,
    pending,
    error: syncError || error,
    go,
    send,
    jump,
    toggle,
  }
}
export type Life = ReturnType<typeof useLife>

// Keep actor profiles, memories, decisions and their traces out of the sandbox.
export function recordingFrame(life: Life, focus: number): Frame | undefined {
  const { current, event } = life
  if (!current || !event) return
  return {
    selected: event.actor,
    focus,
    actors: event.world.actors.map(({ id, x, z, yaw, avatar }) => ({
      id,
      x,
      z,
      yaw,
      avatar,
      name: id === 'human' ? tr('Вы') : (current.names[id] ?? id),
      gesture: event.actor === id ? (event.gesture ?? 'idle') : 'idle',
      cue: event.actor === id ? event.seq : 0,
      speech: event.actor === id && event.text ? event.text : undefined,
    })),
  }
}

// The comparison can be at event 1000 while the branch only has one event.
// Read a single journal page, skipping all preceding worlds.
export function useReference(api: OwnerApi, id: string, index: number) {
  const after = Math.floor(index / 32) * 32
  const [snapshot, set] = useState<Pick<LifeSnapshot, 'current' | 'events'> & { after: number }>()
  const [error, fail] = useState('')
  useEffect(() => {
    fail('')
    set(undefined)
    if (!id) return
    const controller = new AbortController()
    void read(api, { action: 'status', id, after }, controller.signal)
      .then(({ current, events }) => {
        if (current?.id !== id) throw Error(tr('Запуск недоступен.'))
        if (!controller.signal.aborted) set({ current, events, after })
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(describe(e))
      })
    return () => controller.abort()
  }, [api, id, after])
  const ready = snapshot?.current?.id === id && snapshot.after === after
  return {
    current: ready ? snapshot.current : null,
    event: ready ? snapshot.events[index - after] : undefined,
    error,
  }
}
