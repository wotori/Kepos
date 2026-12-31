import { useEffect, useRef, useState } from 'react'
import { tr } from '../i18n'
import type { ArtCard, ArtTrail, DialogueScene, Interaction, OwnerApi } from '../api/owner'
import { describe, RequestError } from '../api/transport'

export type Slide = {
  interaction?: Interaction
  number: number
  generatedBy?: string
  focused?: boolean
  direction?: string
  card: ArtCard
  index: number
  stride: number
  trail?: ArtTrail
  question?: string
  cue?: string
}
type Prepared = Slide & { preview?: string; record?: boolean; offline?: boolean }
export type Program = {
  live: boolean
  discovery?: boolean
  topics?: string[]
  topic?: string
  dialogue?: boolean
  archiveId?: string
  scene?: DialogueScene
  thinking?: boolean
  restart?: number
}
// Ephemeral only. Keep the position across a discussion without keeping
// the canvas, timers or a generation running behind the chat.
export type ArtBookmark = {
  program: Program
  returnTo?: ArtBookmark
  launch?: boolean
  reading: boolean
  session: number
  seen: Slide[]
  position: number
  topic?: string
  avoid?: string[]
  pendingCue?: string
  draft?: string
  saved: Set<ArtCard>
}
export const seed = () => crypto.getRandomValues(new Uint32Array(1))[0]

// Start a clean model trail with just the selected card. The source stream
// stays in the browser as a paused bookmark, never in the model request.
export function studyCard(source: ArtBookmark): ArtBookmark {
  const { card, generatedBy } = source.seen[source.position]
  const topic = [...card.title].slice(0, 80).join('').trim()
  return {
    program: { live: true, topic },
    returnTo: source,
    launch: true,
    reading: source.reading,
    session: seed(),
    seen: [{ card, generatedBy, number: 1, index: 0, stride: 1 }],
    position: 0,
    topic,
    saved: source.saved.has(card) ? new Set([card]) : new Set(),
  }
}

// Only card generation is safe to repeat here. Never retry writes, dialogue
// turns, authentication, missing model or memory admission failures.
const retryDelays = [2, 5, 10, 20, 30]
function cardError(error: unknown, generate: boolean) {
  const status = error instanceof RequestError ? error.status : undefined
  if (generate && status !== undefined && [0, 408, 409, 429, 502, 503, 504].includes(status)) {
    const message =
      status === 409 || status === 429
        ? tr('Модель занята.')
        : status === 502
          ? describe(error)
          : status === 503
            ? tr('Сервис временно недоступен.')
            : tr('Связь прервалась.')
    return { message, retryable: true, conflict: false }
  }
  return { message: describe(error), retryable: false, conflict: status === 412 }
}

// A single look-ahead slot. Changing program unmounts the player, aborts
// inference and discards unshown cards. Going back never invokes the model.
export function useArtStream(api: OwnerApi, model: string, program: Program, resume?: ArtBookmark) {
  const source = resume?.returnTo
  const origin = source?.seen[source.position].card
  const [session] = useState(() => resume?.session ?? seed())
  const [seen, setSeen] = useState<Slide[]>(resume?.seen ?? [])
  const [position, seek] = useState(resume?.position ?? -1)
  const [ready, prepare] = useState<Prepared>()
  const [thinking, enableThinking] = useState(false)
  const [preview, showPreview] = useState<string>()
  const [waiting, advance] = useState(!resume || !!resume.launch)
  const [paused, pause] = useState(!!resume && !resume.launch)
  const [hidden, hide] = useState(document.hidden)
  const [problem, fail] = useState<ReturnType<typeof cardError>>()
  const [remaining, countDown] = useState(0)
  const [attempt, retry] = useState(0)
  const [recording, record] = useState(false)
  const [revealed, reveal] = useState(!!resume?.launch)
  const [notice, report] = useState('')
  const [progress, tick] = useState(0)
  const { saved, save } = useCardStars(api, seen, report, resume)
  const current = seen[position]
  const card = current?.card
  const playing = !paused && !hidden
  const { live, topics } = program
  const [topic, focus] = useState(resume ? resume.topic : program.topic)
  const [avoid, exclude] = useState<string[]>(resume?.avoid ?? [])
  const [cue, ask] = useState<string>()
  function changeTopic(value?: string, question?: string) {
    ask(question)
    focus(value)
    retry(0)
    prepare(undefined)
    fail(undefined)
    setSeen(seen.slice(0, position + 1))
    advance(true)
  }
  // Only discard the unshown look-ahead. Keep the question trail and displayed slides.
  useEffect(() => {
    prepare(undefined)
    retry(0)
    fail(undefined)
  }, [model])
  const eligible =
    (!live || !!model) &&
    !recording &&
    !hidden &&
    !ready &&
    (playing || waiting) &&
    position === seen.length - 1
  const fetchNext = eligible && !problem
  const autoRetry = eligible && !!problem?.retryable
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
    const recent = seen.slice(-16).map(({ card }) => card.title)
    async function load() {
      const request = {
        seed: session,
        index,
        model,
        recent,
        thinking: thinking || undefined,
        topic,
        trail: current?.trail,
        follow:
          live && topic && current
            ? {
                context: current.card.body.replace(/\s+/gu, ' ').trim(),
                question: cue,
                direction: cue ? undefined : current.direction,
                origin,
              }
            : undefined,
        discovery:
          program.discovery && !topic
            ? {
                visited: [...new Set(seen.map((slide) => slide.card.topic).reverse())].slice(0, 16),
                avoid,
              }
            : undefined,
        attempt,
      }
      const mixed = topics && !topic
      const offline = { action: 'card' as const, seed: session, index }
      const query = mixed
        ? { action: 'collection' as const, topics, request }
        : live || topics
          ? { action: 'generate' as const, request }
          : offline
      try {
        let skipped = false
        const result = await api.call('/art/stream', query, signal).catch((error) => {
          if (
            !mixed ||
            signal.aborted ||
            !(error instanceof RequestError) ||
            ![409, 424, 502, 503, 504].includes(error.status)
          )
            throw error
          skipped = true
          return api.call('/art/stream', offline, signal)
        })
        if (!signal.aborted && 'card' in result)
          prepare({
            number: (current?.number ?? 0) + 1,
            generatedBy: live ? model : undefined,
            focused: !!topic,
            direction: topic ? (cue ?? current?.direction) : undefined,
            card: result.card,
            question: result.question,
            record: result.record || (!!topic && (live || !!topics)),
            offline: skipped,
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
        fail(cardError(error, !!(live || topics)))
      }
    }
    void load()
    return () => controller.abort()
  }, [
    api,
    model,
    session,
    live,
    topics,
    topic,
    attempt,
    fetchNext,
    current,
    seen,
    thinking,
    program.discovery,
    origin,
    cue,
    avoid,
  ])

  useEffect(() => {
    if (!ready || !waiting || hidden || (live && ready.generatedBy !== model)) return
    // Keep auxiliary output out of saved cards, history, prompts and bookmarks.
    const { preview, record: shouldRecord, offline, ...slide } = ready
    showPreview(preview)
    ask(undefined)
    const list = [...seen.slice(-127), slide]
    setSeen(list)
    retry(0)
    seek(list.length - 1)
    advance(false)
    prepare(undefined)
    report(offline ? tr('Генерация недоступна. Показываю карточку из библиотеки.') : '')
    tick(0)
    reveal(paused)
    if (shouldRecord) {
      record(true)
      api
        .call('/art/stream', { action: 'record', card: ready.card })
        .catch(() => report(tr('Карточку не удалось записать в историю темы.')))
        .finally(() => record(false))
    }
  }, [api, hidden, live, model, topic, ready, waiting, seen])

  // Keep the 20-second cadence for short pieces. Give a longer explanation
  // enough time to type, read, and reach the source before the next card.
  const duration = card
    ? Math.max(card.durationSecs, Math.ceil((card.body.length + card.title.length) / 14))
    : 0
  // Count visible reading time only. Waiting for inference never skips a card.
  useEffect(() => {
    if (!card || !playing || waiting) return
    let then = performance.now()
    const timer = window.setInterval(() => {
      const now = performance.now()
      const delta = (now - then) / (duration * 1000)
      then = now
      tick((value) => Math.min(1, value + delta))
    }, 80)
    return () => clearInterval(timer)
  }, [card, duration, playing, waiting])
  function move(direction: 1 | -1) {
    const next = position + direction
    if (next < 0) return
    if (next < seen.length) {
      if (live) {
        ask(undefined)
        if (program.discovery) focus(seen[next].focused ? seen[next].card.topic : undefined)
        prepare(undefined)
        fail(undefined)
      }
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

  // An explicitly requested card (e.g. a question sent on pause) is still
  // wanted even when automatic playback is off. Keep the same slot and cue.
  const delay = retryDelays[Math.min(attempt, retryDelays.length - 1)]
  useEffect(() => {
    if (!autoRetry) return
    const deadline = Date.now() + delay * 1000
    countDown(delay)
    const ticker = window.setInterval(() => {
      countDown(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
    }, 1000)
    const timer = window.setTimeout(() => {
      retry((n) => n + 1)
      fail(undefined)
    }, delay * 1000)
    return () => {
      clearInterval(ticker)
      clearTimeout(timer)
    }
  }, [autoRetry, delay, problem])

  return {
    thinking,
    preview,
    toggleThinking() {
      prepare(undefined)
      showPreview(undefined)
      enableThinking(!thinking)
      fail(undefined)
      retry(0)
    },
    bookmark: (reading: boolean): ArtBookmark => ({
      program,
      returnTo: source,
      reading,
      session,
      seen,
      position,
      topic,
      avoid,
      saved,
    }),
    card,
    generatedBy: current?.generatedBy,
    question: current?.question,
    nextQuestion: current?.trail?.question,
    // Quote the trail only on explicit discussion. Never include a neighbouring discovery.
    context:
      (origin || program.discovery) && current?.focused
        ? seen
            .slice(Math.max(0, position - 3), position)
            .filter((s) => s.card === origin || s.card.topic === card?.topic)
            .map((s) => s.card)
        : [],
    avoid,
    setAvoid(values: string[]) {
      exclude(values)
      changeTopic()
    },
    number: current?.number,
    position,
    topic,
    changeTopic,
    playing,
    paused,
    revealed,
    progress,
    duration,
    waiting,
    notice,
    report,
    saved: !!card && saved.has(card),
    save: () => card && save(card),
    move,
    pauseReading() {
      pause(true)
      reveal(true)
      advance(false)
    },
    toggle: () => {
      reveal(true)
      pause(!paused)
      if (!paused) advance(false)
      else if (!card) advance(true)
    },
    conflict: problem?.conflict,
    retryIn: autoRetry ? remaining || delay : undefined,
    retrying: fetchNext && attempt > 0,
    failure:
      position === seen.length - 1 && (!problem?.retryable || eligible) ? (problem?.message ?? '') : '',
    again: () => {
      retry((n) => n + 1)
      fail(undefined)
      advance(true)
    },
  }
}

export function useCardStars(
  api: OwnerApi,
  seen: Slide[],
  report: (text: string) => void,
  resume?: ArtBookmark,
) {
  const [saved, star] = useState(() => resume?.saved ?? new Set<ArtCard>())
  const saving = useRef(new Set<ArtCard>())
  async function save(card: ArtCard) {
    if (saving.current.has(card) || saved.has(card)) return
    saving.current.add(card)
    try {
      await api.call('/art/stream', { action: 'save', card })
      // If the original is starred during exploration, reflect it on return too.
      const source = resume?.returnTo
      if (source && source.seen[source.position].card === card) source.saved.add(card)
      star((old) => new Set([...old].filter((item) => seen.some((s) => s.card === item)).concat(card)))
    } catch (error) {
      report(describe(error))
    } finally {
      saving.current.delete(card)
    }
  }
  return { saved, save }
}
