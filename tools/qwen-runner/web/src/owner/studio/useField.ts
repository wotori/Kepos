import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useLab } from './Lab'
import { tr } from '../../i18n'
import type { CompanionCommand, CompanionResult, Config } from '../../api/companion'
import {
  avatars,
  type Actor,
  type FieldRequest,
  type Gesture,
  type Line,
  type Scene,
  type World,
} from '../../api/field'
import type { OwnerApi } from '../../api/owner'
import { describe } from '../../api/transport'
import { companionProblem } from './Companions'
import type { Frame } from './FieldStage'

type Data = CompanionResult & { scene: Scene }
export type Speech = Line & { audience: string[]; model?: string; harness?: string; gesture?: Gesture }
export type Session = {
  visitor?: string
  api: OwnerApi
  saved: RefObject<World | null>
  working: (b: boolean) => void
}

function start(): World {
  return {
    format: 'kepos.world/1',
    title: tr('Общее поле'),
    radius: 8,
    actors: [{ id: 'human', avatar: 'astronaut', x: 0, z: 0, yaw: 0, about: '' }],
  }
}

function spawn(world: World, id: string, roster?: CompanionResult['companions']): World {
  const { actors } = world
  const anchor = actors.find((a) => a.id === 'human')!
  const member = roster?.find((c) => c.id === id)
  const avatar =
    member?.avatar ??
    avatars.find((a) => !actors.some((p) => p.avatar === a)) ??
    avatars[actors.length % avatars.length]
  // Search successive rings, including at the boundary of the editable map.
  for (let i = 0; i < 80; i++) {
    const angle = ([1, 3, 5, 7, 0, 4, 2, 6][i % 8] * Math.PI) / 4
    const radius = 2 + Math.floor(i / 8)
    const x = anchor.x + radius * Math.cos(angle),
      z = anchor.z - radius * Math.sin(angle)
    if (Math.max(Math.abs(x), Math.abs(z)) > 10000 || actors.some((a) => Math.hypot(a.x - x, a.z - z) < 1))
      continue
    return {
      ...world,
      actors: [
        ...actors,
        { id, avatar, x, z, yaw: Math.atan2(anchor.x - x, anchor.z - z), about: member?.about ?? '' },
      ],
    }
  }
  throw Error(tr('Нет свободного места рядом.'))
}

function heard(world: World, actor: string, text: string): Speech {
  const from = world.actors.find((a) => a.id === actor)!
  return {
    actor,
    text,
    audience: world.actors
      .filter((a) => Math.hypot(from.x - a.x, from.z - a.z) <= world.radius)
      .map((a) => a.id),
  }
}

export function useField({ api, saved, working, visitor }: Session) {
  const { bindings, lines: normalLines, log: normalLog } = useLab()
  const [data, set] = useState<Data>()
  const [error, warn] = useState('')
  const [busy, wait] = useState(false)
  const [debug, reveal] = useState(false)
  const [focus, centre] = useState(0)
  const [privateLines, privateLog] = useState<Speech[]>([])
  const [acting, perform] = useState('')
  const lines = debug ? privateLines : normalLines
  const log = debug ? privateLog : normalLog
  const [cue, signal] = useState({ actor: '', gesture: 'idle' as Gesture, n: 0 })
  const [remaining, play] = useState(0)
  const [model, choose] = useState(bindings.size ? 'personal' : '')
  const active = useRef<AbortController | null>(null)
  // Keep the command dispatcher stable when switching visibility. A debug
  // exchange must never seed the next real or cloud-backed conversation.
  const request = useCallback(
    async (task: (send: (cmd: CompanionCommand) => Promise<CompanionResult>) => Promise<CompanionResult>) => {
      if (active.current) return false
      const controller = new AbortController()
      active.current = controller
      wait(true)
      working(true)
      warn('')
      try {
        let sourceDebug = false
        let source: string | undefined
        const reply = await task(async (command) => {
          if (command.op === 'field') {
            source = command.request.step?.model
            sourceDebug = command.request.debug
          }
          const reply = await api.call('/studio', { action: 'companion', command }, controller.signal)
          if (controller.signal.aborted) throw Error()
          if ('issue' in reply)
            throw Error(
              command.op === 'field' && reply.issue === 'graph'
                ? tr('Не удалось проверить граф.')
                : command.op === 'field' && reply.issue === 'invalid'
                  ? tr('Проверьте карту, расстояние и наличие спутников в каталоге.')
                  : companionProblem(reply.issue),
            )
          if (!('companions' in reply)) throw Error(tr('Операция не выполнена.'))
          return reply
        })
        if (controller.signal.aborted) return false
        if (!reply.scene) throw Error(tr('Операция не выполнена.'))
        const { world, event, perception, modelUsed } = reply.scene
        saved.current = world
        set({ ...reply, scene: reply.scene })
        if (event) {
          const actor = perception.self.id
          signal((c) => ({ actor, gesture: event.gesture, n: c.n + 1 }))
          const append = sourceDebug ? privateLog : normalLog
          append((l) => [
            ...l.slice(-29),
            {
              ...heard(world, actor, event.reply),
              model: modelUsed === false ? 'rules' : (source ?? 'rules'),
              harness: reply.companion?.harness?.name,
              gesture: event.gesture,
            },
          ])
        }
        return true
      } catch (e) {
        if (!controller.signal.aborted) {
          warn(describe(e))
          play(0)
        }
        return false
      } finally {
        if (active.current === controller) {
          active.current = null
          wait(false)
          working(false)
        }
      }
    },
    [api, saved, working, normalLog],
  )
  const inspect = useCallback(
    (requestData: FieldRequest) => request((send) => send({ op: 'field', request: requestData })),
    [request],
  )
  const reset = useCallback(async () => {
    const previous = saved.current ?? start()
    if (!visitor && previous.actors.length === 1)
      return inspect({ world: previous, selected: 'human', debug: false })
    return request(async (send) => {
      const { companions } = await send({ op: 'list' })
      // A saved layout may refer to a character archived in another tab.
      const world = {
        ...previous,
        actors: previous.actors.filter((a) => a.id === 'human' || companions.some((c) => c.id === a.id)),
      }
      if (world.actors.length !== previous.actors.length) {
        const ids = new Set(world.actors.map((a) => a.id))
        normalLog((items) => items.filter((line) => ids.has(line.actor)))
      }
      const person = companions.find((c) => c.id === visitor)
      if (!visitor || !person)
        return send({ op: 'field', request: { world, selected: 'human', debug: false } })
      if (world.actors.length >= 8 && !world.actors.some((a) => a.id === visitor)) {
        warn(tr('Поле заполнено. Уберите одного спутника и добавьте другого.'))
        return send({ op: 'field', request: { world, selected: 'human', debug: false } })
      }
      const next = world.actors.some((a) => a.id === visitor)
        ? {
            ...world,
            actors: world.actors.map((a) =>
              a.id === visitor ? { ...a, about: person.about, avatar: person.avatar } : a,
            ),
          }
        : spawn(world, visitor, companions)
      return send({ op: 'field', request: { world: next, selected: visitor, debug: false } })
    })
  }, [inspect, saved, visitor, request, normalLog])
  useEffect(() => {
    void reset()
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [reset])
  const scene = data?.scene
  const world = scene?.world
  const selected = scene?.perception.self.id ?? 'human'
  const actor = world?.actors.find((a) => a.id === selected)
  const names = new Map(data?.companions.map((p) => [p.id, p.name]))
  names.set('human', tr('Вы'))
  const speaker = lines.at(-1)
  const frame: Frame = {
    selected,
    focus,
    actors:
      world?.actors.map(({ id, x, z, yaw, avatar }) => ({
        id,
        x,
        z,
        yaw,
        avatar,
        name: names.get(id)!,
        gesture: cue.actor === id ? cue.gesture : 'idle',
        cue: cue.actor === id ? cue.n : 0,
        speech: !debug && speaker?.actor === id ? speaker.text : undefined,
      })) ?? [],
  }

  const step = useCallback(
    async (id: string) => {
      if (!world || id === 'human') return false
      perform(id)
      return request(async (send) => {
        const base = { world, selected: id, debug }
        const person =
          id === selected ? data?.companion : (await send({ op: 'field', request: base })).companion
        if (!person) throw Error(tr('Проверьте карту, расстояние и наличие спутников в каталоге.'))
        const recent = lines
          .filter((l) => l.audience.includes(id) && world.actors.some((a) => a.id === l.actor))
          .slice(-8)
          .map(({ actor, text }) => ({ actor, text }))
        return send({
          op: 'field',
          request: {
            ...base,
            step: {
              revision: person.revision,
              ...(model === 'personal' ? bindings.get(id) : { model: model || undefined }),
              recent,
            },
          },
        })
      }).finally(() => perform(''))
    },
    [request, world, debug, selected, data, lines, model, bindings],
  )
  useEffect(() => {
    if (!remaining || busy || !world) return
    const agents = world.actors.filter((a) => a.id !== 'human')
    if (!agents.length || document.hidden) {
      play(0)
      return
    }
    const index = agents.findIndex((a) => a.id === selected)
    const next = agents[remaining === 6 ? Math.max(index, 0) : (index + 1) % agents.length]
    const pause = () => {
      if (document.hidden) play(0)
    }
    document.addEventListener('visibilitychange', pause)
    const timer = setTimeout(
      () => {
        void step(next.id).then((ok) => play((n) => (ok ? Math.max(0, n - 1) : 0)))
      },
      remaining === 6 ? 30 : Math.max(3000, (scene?.waitSeconds ?? 0) * 1000),
    )
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', pause)
    }
  }, [remaining, world, busy, selected, step, scene?.waitSeconds])

  function stop() {
    play(0)
    active.current?.abort()
  }
  function focusOn() {
    centre((n) => n + 1)
  }
  async function place(id: string, name?: string) {
    if (!world || world.actors.length >= 8) return false
    return request(async (send) => {
      if (name) id = (await send({ op: 'create', name })).companion!.id
      return send({
        op: 'field',
        request: { world: spawn(world, id, data?.companions), selected: id, debug },
      })
    })
  }
  async function tune(config: Config) {
    if (!world || !data?.companion) return false
    const revision = data.companion.revision
    return request(async (send) => {
      await send({ op: 'tune', id: selected, revision, config })
      return send({ op: 'field', request: { world, selected, debug } })
    })
  }
  async function changeDebug(enabled: boolean) {
    if (!world) return
    privateLog([])
    normalLog([])
    reveal(enabled)
    signal({ actor: '', gesture: 'idle', n: 0 })
    if (!(await inspect({ world, selected, debug: enabled }))) reveal(!enabled)
  }
  async function remove() {
    if (!world || selected === 'human') return
    if (
      await inspect({
        world: { ...world, actors: world.actors.filter((a) => a.id !== selected) },
        selected: 'human',
        debug,
      })
    ) {
      log((l) => l.filter((s) => s.actor !== selected))
      focusOn()
    }
  }
  async function load(file: File) {
    let map: World
    try {
      if (file.size > 32768) throw Error()
      map = JSON.parse(await file.text())
    } catch {
      warn(tr('Ожидается карта JSON до 32 КБ.'))
      return
    }
    if (await inspect({ world: map, selected: 'human', debug: false })) {
      reveal(false)
      normalLog([])
      privateLog([])
      focusOn()
      signal({ actor: '', gesture: 'idle', n: 0 })
    }
  }
  function edit(patch: Partial<Actor>, settings: Partial<Pick<World, 'radius' | 'title'>> = {}) {
    if (!world) return Promise.resolve(false)
    return inspect({
      selected,
      debug,
      world: {
        ...world,
        ...settings,
        actors: world.actors.map((a) => (a.id === selected ? { ...a, ...patch } : a)),
      },
    })
  }
  function say(text: string) {
    if (world && text.trim()) log((l) => [...l.slice(-29), heard(world, 'human', text.trim())])
  }
  function gesture(gesture: Gesture) {
    signal((c) => ({ actor: selected, gesture, n: c.n + 1 }))
  }
  function select(id: string) {
    if (!world || remaining || busy) return
    void inspect({ world, selected: id, debug })
  }
  function move(x: number, z: number) {
    if (!actor || remaining || busy) return
    void edit({ x, z, yaw: Math.atan2(x - actor.x, z - actor.z) })
  }
  return {
    data,
    world,
    selected,
    actor,
    scene,
    frame,
    names,
    debug,
    changeDebug,
    focusOn,
    model,
    choose,
    remaining,
    acting,
    play,
    stop,
    step,
    lines,
    say,
    place,
    tune,
    load,
    remove,
    edit,
    select,
    move,
    gesture,
    busy,
    error,
    reset,
  }
}
