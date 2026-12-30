import { useEffect, useRef, useState } from 'react'
import { tr } from '../i18n'
import type { ArtCard, ArtTrail, DialogueScene, OwnerApi } from '../api/owner'
import { describe, RequestError } from '../api/transport'

type Slide = { number: number; card: ArtCard; index: number; stride: number; trail?: ArtTrail; cue?: string }
type Prepared = Slide & { preview?: string }
export type Program = {
  live: boolean
  topic?: string
  dialogue?: boolean
  scene?: DialogueScene
  restart?: number
}
// Ephemeral only. Keep the position across a discussion without keeping
// the canvas, timers or a generation running behind the chat.
export type ArtBookmark = {
  program: Program
  reading: boolean
  session: number
  seen: Slide[]
  position: number
  topic?: string
  saved: Set<ArtCard>
}
const seed = () => crypto.getRandomValues(new Uint32Array(1))[0]

// A single look-ahead slot. Changing program unmounts the player, aborts
// inference and discards unshown cards. Going back never invokes the model.
export function useArtStream(
  api: OwnerApi,
  model: string,
  program: Program,
  resume?: ArtBookmark,
  suspended = false,
) {
  const [session] = useState(() => resume?.session ?? seed())
  const [seen, setSeen] = useState<Slide[]>(resume?.seen ?? [])
  const [position, seek] = useState(resume?.position ?? -1)
  const [ready, prepare] = useState<Prepared>()
  const [thinking, enableThinking] = useState(false)
  const [preview, showPreview] = useState<string>()
  const [cue, setCue] = useState<string>()
  const [waiting, advance] = useState(!resume)
  const [paused, pause] = useState(!!resume)
  const [background, hide] = useState(document.hidden)
  const hidden = background || suspended
  const [failure, fail] = useState('')
  const [transient, backoff] = useState(false)
  const [attempt, retry] = useState(0)
  const [recording, record] = useState(false)
  const [revealed, reveal] = useState(false)
  const [notice, report] = useState('')
  const [progress, tick] = useState(0)
  const [saved, star] = useState(() => resume?.saved ?? new Set<ArtCard>())
  const saving = useRef(new Set<ArtCard>())
  const current = seen[position]
  const card = current?.card
  const playing = !paused && !hidden
  const { live, dialogue, scene } = program
  const [topic, focus] = useState(resume ? resume.topic : program.topic)
  function changeTopic(value?: string) {
    focus(value)
    retry(0)
    prepare(undefined)
    fail('')
    setSeen(seen.slice(0, position + 1))
    advance(true)
  }
  const fetchNext =
    !recording && !hidden && !ready && !failure && (playing || waiting) && position === seen.length - 1
  useEffect(() => {
    const update = () => hide(document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  useEffect(() => {
    if (!fetchNext) return
    const controller = new AbortController()
    const { signal } = controller
    const index = current ? current.index + (topic ? current.stride : 1) : 0
    const recent = dialogue ? [] : seen.slice(-16).map(({ card }) => card.title)
    // A just-cancelled generation may still be releasing the model.
    // Retry once quickly. Space out further attempts while playing.
    let timer: number | undefined
    async function load(offset: number) {
      const query = live
        ? {
            action: 'generate' as const,
            request: {
              seed: session,
              index,
              model,
              recent,
              thinking: thinking || undefined,
              dialogue: dialogue ? { lines: seen.slice(-4).map((s) => s.card.body), cue, scene } : undefined,
              topic,
              trail: current?.trail,
              attempt: attempt + offset,
            },
          }
        : { action: 'card' as const, seed: session, index }
      try {
        const result = await api.call('/art/stream', query, signal)
        if (!signal.aborted && 'card' in result)
          prepare({
            number: (current?.number ?? 0) + 1,
            card: result.card,
            cue,
            preview:
              result.preview === undefined
                ? undefined
                : (result.fallback ? tr('Первая попытка. Ответ получен при повторе.') + ' ' : '') +
                  result.preview +
                  (result.truncated ? '…' : ''),
            trail: result.trail,
            index,
            stride: result.stride ?? 1,
          })
      } catch (error) {
        if (signal.aborted) return
        if (live && error instanceof RequestError && [409, 502].includes(error.status)) {
          if (!offset) timer = window.setTimeout(() => void load(1), 1500)
          else {
            backoff(true)
            fail(error.status === 409 ? tr('Модель занята.') : tr('Модель не вернула подходящую карточку.'))
          }
        } else {
          backoff(false)
          fail(describe(error))
        }
      }
    }
    void load(0)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [api, model, session, live, topic, attempt, fetchNext, current, seen, dialogue, cue, thinking, scene])

  useEffect(() => {
    if (!ready || !waiting || hidden) return
    // Keep auxiliary output out of saved cards, history, prompts and bookmarks.
    const { preview, ...slide } = ready
    showPreview(preview)
    setCue(undefined)
    const list = [...seen.slice(-127), slide]
    setSeen(list)
    retry(0)
    seek(list.length - 1)
    advance(false)
    prepare(undefined)
    report('')
    tick(0)
    reveal(paused)
    if (live && topic && !dialogue) {
      record(true)
      api
        .call('/art/stream', { action: 'record', card: ready.card })
        .catch(() => report(tr('Карточку не удалось записать в историю темы.')))
        .finally(() => record(false))
    }
  }, [api, hidden, live, topic, ready, waiting, seen, dialogue])

  // Count visible reading time only. Waiting for inference never skips a card.
  useEffect(() => {
    if (!card || !playing || waiting) return
    let then = performance.now()
    const timer = window.setInterval(() => {
      const now = performance.now()
      const delta = (now - then) / (card.durationSecs * 1000)
      then = now
      tick((value) => Math.min(1, value + delta))
    }, 80)
    return () => clearInterval(timer)
  }, [card, playing, waiting])
  function move(direction: 1 | -1) {
    moveTo(position + direction)
  }
  function moveTo(next: number) {
    if (next < 0) return
    if (next < seen.length) {
      showPreview(undefined)
      advance(false)
      report('')
      seek(next)
      tick(0)
      reveal(paused)
    } else advance(true)
  }
  useEffect(() => {
    if (progress === 1 && playing && !waiting) move(1)
  }, [progress, playing, waiting, position, seen.length])

  useEffect(() => {
    if (!failure || !transient || !playing || position !== seen.length - 1) return
    const delay = window.setTimeout(() => {
      retry((n) => n + 2)
      fail('')
    }, 20000)
    return () => clearTimeout(delay)
  }, [failure, transient, playing, position, seen.length])

  async function save() {
    if (!card || saving.current.has(card) || saved.has(card)) return
    saving.current.add(card)
    try {
      await api.call('/art/stream', { action: 'save', card })
      star((old) => new Set([...old].filter((item) => seen.some((s) => s.card === item)).concat(card)))
    } catch (error) {
      report(describe(error))
    } finally {
      saving.current.delete(card)
    }
  }
  return {
    seen,
    revisit(index: number) {
      if (!seen[index]) return
      pause(true)
      moveTo(index)
    },
    previous: seen[position - 1]?.card,
    atEnd: position === seen.length - 1,
    cue: current?.cue,
    pendingCue: cue,
    inject(text: string) {
      if (!dialogue || !text.trim() || position !== seen.length - 1) return
      prepare(undefined)
      setCue(text.trim())
      retry((n) => n + 1)
      fail('')
      advance(true)
      pause(false)
    },
    thinking,
    preview,
    toggleThinking() {
      prepare(undefined)
      showPreview(undefined)
      enableThinking(!thinking)
      fail('')
      retry(0)
    },
    bookmark: (reading: boolean): ArtBookmark => ({
      program,
      reading,
      session,
      seen,
      position,
      topic,
      saved,
    }),
    card,
    number: current?.number,
    position,
    topic,
    changeTopic,
    playing,
    paused,
    revealed,
    progress,
    waiting,
    notice,
    report,
    saved: !!card && saved.has(card),
    save,
    move,
    toggle: () => {
      reveal(true)
      pause(!paused)
      if (!paused && card) advance(false)
    },
    failure: position === seen.length - 1 ? failure : '',
    again: () => {
      retry((n) => n + 2)
      fail('')
      advance(true)
    },
  }
}
