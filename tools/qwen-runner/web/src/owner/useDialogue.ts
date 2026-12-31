import { useEffect, useState } from 'react'
import type { DialogueScene, DialogueTurn, OwnerApi } from '../api/owner'
import { describe, RequestError } from '../api/transport'
import { tr } from '../i18n'
import { readDialogue } from './dialogueArchive'
import { seed, useCardStars, type ArtBookmark, type Slide } from './useArtStream'

export type Trace = {
  text: string
  truncated: boolean
  fallback: boolean
  started: number
  elapsed?: number
}
type Activity = { speaker: number; trace: Trace; waiting?: boolean }

export function speakingStatus(activity: Activity, thinking: boolean) {
  if (activity.waiting) return tr('Ждёт модель…')
  return thinking && !activity.trace.fallback ? tr('Думает…') : tr('Готовит ответ…')
}

type Mode = 'play' | 'pause' | 'step'

export function dialogueSlides(turns: DialogueTurn[]): Slide[] {
  return turns.map(({ number, card, cue, context }) => ({
    interaction: context.interaction,
    number,
    card,
    cue: cue ?? undefined,
    index: number - 1,
    stride: 1,
  }))
}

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
  archiveId: string | undefined,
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
  const [stale, invalidate] = useState(false)
  const [before, page] = useState<number>()
  const [failure, fail] = useState('')
  const [attempt, retry] = useState(0)
  const [due, schedule] = useState(0)
  const running = !editing && !hidden && mode !== 'pause' && !before && !stale && !failure
  const index = seen.at(-1)?.number ?? 0

  useEffect(() => {
    const update = () => hide(document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  useEffect(() => {
    if (!archiveId || !before) return
    const controller = new AbortController()
    readDialogue(api, archiveId, controller.signal, before)
      .then((record) => {
        if (controller.signal.aborted) return
        if (record.turns.at(-1)?.number !== before - 1) throw Error(tr('Не удалось получить все данные.'))
        append((current) => [...dialogueSlides(record.turns), ...current])
      })
      .catch((error) => {
        if (!controller.signal.aborted) report(describe(error))
      })
      .finally(() => {
        if (!controller.signal.aborted) page(undefined)
      })
    return () => controller.abort()
  }, [api, archiveId, before])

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
        show({ speaker, trace, waiting: true })
        const result = await api.dialogue(
          {
            model,
            topic,
            seed: session,
            index,
            recent: [],
            attempt: attempt + offset,
            thinking: thinking || undefined,
            dialogue: { archiveId, scene, cue, lines: seen.slice(-4).map((s) => s.card.body) },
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
        append([
          ...seen.slice(seen.length >= 128 ? 1 : 0),
          { card: result.card, interaction: result.interaction, cue, index, number: index + 1, stride: 1 },
        ])
        setCue(undefined)
        // Leave time to read a longer turn. A manual step bypasses this delay.
        const readingMs = Math.min(16000, Math.max(4000, [...result.card.body].length * 45))
        schedule(performance.now() + readingMs)
        retry(0)
        if (mode === 'step') setMode('pause')
      } catch (error) {
        if (signal.aborted) return
        show(undefined)
        if (error instanceof RequestError && error.status === 410) {
          invalidate(true)
          setMode('pause')
          fail(tr('Диалог изменён или удалён. Откройте историю диалогов.'))
        } else if (error instanceof RequestError && [409, 502].includes(error.status)) {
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
  }, [api, session, model, topic, scene, seen, index, cue, running, mode, thinking, due, attempt, archiveId])

  function start(mode: Mode) {
    if (stale || before) return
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
    stale,
    loading: !!before,
    earlier:
      archiveId && seen[0]?.number > 1
        ? () => {
            pause()
            report('')
            page(seen[0].number)
          }
        : undefined,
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
      if (!text.trim() || cue || stale || before) return
      setCue(text.trim())
      start('play')
    },
  }
}
