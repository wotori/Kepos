import { useEffect, useState } from 'react'
import type { DialogueScene, OwnerApi } from '../api/owner'
import { describe, RequestError } from '../api/transport'
import { tr } from '../i18n'
import { seed, useCardStars, type ArtBookmark, type Slide } from './useArtStream'

export type Trace = {
  text: string
  truncated: boolean
  fallback: boolean
  started: number
  elapsed?: number
}
type Activity = { speaker: number; trace: Trace }
type Mode = 'play' | 'pause' | 'step'

// One live turn at a time. Never pre-generate a reply behind the transcript.
// Only validated lines enter the next request. Partial output belongs to the
// current speaker and is discarded on cancellation or leaving this room.
export function useDialogue(
  api: OwnerApi,
  model: string,
  topic: string,
  scene: DialogueScene,
  editing: boolean,
  initialThinking: boolean,
  resume?: ArtBookmark,
) {
  const [session] = useState(() => resume?.session ?? seed())
  const [seen, append] = useState<Slide[]>(resume?.seen ?? [])
  const [cue, setCue] = useState(resume?.pendingCue)
  const [notice, report] = useState('')
  const stars = useCardStars(api, seen, report, resume)
  const [mode, setMode] = useState<Mode>(resume ? 'pause' : 'play')
  const [hidden, hide] = useState(document.hidden)
  const [thinking, enable] = useState(!resume && initialThinking)
  const [activity, show] = useState<Activity>()
  const [traces, keep] = useState<Record<number, Trace>>({})
  const [failure, fail] = useState('')
  const [attempt, retry] = useState(0)
  const [due, schedule] = useState(0)
  const running = !editing && !hidden && mode !== 'pause' && !failure
  const index = seen.at(-1)?.number ?? 0

  useEffect(() => {
    const update = () => hide(document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  // When a foreground chat preempts the dialogue, give it time to finish.
  // Manual single steps always stop after the requested turn.
  useEffect(() => {
    if (!failure || hidden || editing || mode !== 'play') return
    const timer = window.setTimeout(() => {
      retry((n) => n + 2)
      fail('')
    }, 20000)
    return () => clearTimeout(timer)
  }, [failure, hidden, editing, mode])

  useEffect(() => {
    if (!running) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    async function run(offset: number) {
      const speaker = index % scene.participants.length
      let trace: Trace = { text: '', truncated: false, fallback: false, started: performance.now() }
      try {
        if (!api.dialogue) throw Error(tr('Диалог недоступен.'))
        const result = await api.dialogue(
          {
            model,
            topic,
            seed: session,
            index,
            recent: [],
            attempt: attempt + offset,
            thinking: thinking || undefined,
            dialogue: { scene, cue, lines: seen.slice(-4).map((s) => s.card.body) },
          },
          signal,
          (event) => {
            if (signal.aborted) return
            if ('thinking' in event) {
              trace = { ...trace, text: trace.text + event.thinking, truncated: event.truncated }
            } else if (event.stage === 'fallback') trace = { ...trace, fallback: true }
            else {
              if (event.speaker !== speaker) throw Error(tr('Ответ прерван.'))
              trace = { ...trace, started: performance.now() }
            }
            show({ speaker, trace })
          },
        )
        if (signal.aborted) return
        if (thinking)
          keep((old) => ({
            ...old,
            [speaker]: {
              ...trace,
              text: result.preview ?? trace.text,
              truncated: !!result.truncated || trace.truncated,
              elapsed: performance.now() - trace.started,
            },
          }))
        show(undefined)
        append([...seen.slice(-127), { card: result.card, cue, index, number: index + 1, stride: 1 }])
        setCue(undefined)
        schedule(performance.now() + 4000)
        retry(0)
        if (mode === 'step') setMode('pause')
      } catch (error) {
        if (signal.aborted) return
        show(undefined)
        if (error instanceof RequestError && [409, 502].includes(error.status)) {
          if (!offset) {
            timer = window.setTimeout(() => void run(1), 1500)
            return
          }
          fail(error.status === 409 ? tr('Модель занята.') : tr('Не удалось получить реплику.'))
          if (mode === 'step') setMode('pause')
        } else {
          fail(describe(error))
          setMode('pause')
        }
      }
    }
    timer = window.setTimeout(() => void run(0), Math.max(0, due - performance.now()))
    return () => {
      controller.abort()
      clearTimeout(timer)
      show(undefined)
    }
  }, [api, session, model, topic, scene, seen, index, cue, running, mode, thinking, due, attempt])

  function start(mode: Mode) {
    if (failure) retry((n) => n + 2)
    fail('')
    schedule(0)
    setMode(mode)
  }
  function pause() {
    setMode('pause')
  }
  return {
    session,
    seen,
    cue,
    activity: running ? activity : undefined,
    traces,
    thinking,
    failure,
    notice,
    report,
    ...stars,
    paused: mode === 'pause',
    stepping: mode === 'step',
    next: index % scene.participants.length,
    pause,
    toggle: () => (mode === 'pause' ? start('play') : pause()),
    again: () => start('play'),
    step: () => start(mode === 'pause' ? 'step' : 'play'),
    toggleThinking: () => {
      enable(!thinking)
      keep({})
      show(undefined)
    },
    inject(text: string) {
      if (!text.trim() || cue) return
      setCue(text.trim())
      start('play')
    },
  }
}
