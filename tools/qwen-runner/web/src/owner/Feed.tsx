import {
  Fragment,
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react'
import { flushSync } from 'react-dom'
import type { Anchor, Conversation } from '../api/owner'
import type { Pending } from '../state/threads'
import type { Actions } from './Editor'
import { Exchange } from './Exchange'
import { QuestionMap } from './QuestionMap'
import { SelectionMenu, anchorRange, contentFor } from './selection'

const batch = 24
export type Navigation = {
  current: () => string | undefined
  goTo: (id: string) => void
  jump: (anchor: Anchor) => void
}
type Props = { chat: Conversation; pending?: Pending; actions: Actions; ref: Ref<Navigation> }

// Keep the question map complete. Only mount a page of expensive answers
// until the reader requests adjacent history or jumps to another question.
export const Feed = memo(function Feed({ chat, pending, actions, ref }: Props) {
  const turns = useMemo(() => (pending ? [...chat.turns, pending] : chat.turns), [chat.turns, pending])
  const [page, setPage] = useState(() => ({ from: Math.max(0, turns.length - batch), to: turns.length }))
  const [active, mark] = useState(0)
  const [below, setBelow] = useState(false)
  const feed = useRef<HTMLElement>(null)
  const messages = useRef<HTMLDivElement>(null)
  const timeout = useRef<number>(undefined)
  const { from, to } = page
  const end = Math.min(turns.length, to)
  const reading = useRef({ width: 0, atEnd: false })
  const locate = useCallback(() => {
    const host = feed.current!
    // A width change rewraps old answers. Keep the last question current
    // only if the reader was already at the end of a completed conversation.
    const width = host.clientWidth
    if (reading.current.atEnd && width !== reading.current.width && !pending)
      host.scrollTop = host.scrollHeight
    const remaining = host.scrollHeight - host.scrollTop - host.clientHeight
    reading.current = { width, atEnd: remaining <= 1 && end === turns.length && !pending }
    const bottom = remaining < 50
    setBelow(!bottom || end < turns.length)
    const top = host.getBoundingClientRect().top + 40
    let current = from
    for (const user of host.querySelectorAll<HTMLElement>('article.user')) {
      if (user.getBoundingClientRect().top >= top) break
      current = Number(user.dataset.index)
    }
    mark(bottom && host.scrollTop > 0 && end === turns.length ? end - 1 : current)
  }, [from, end, turns.length, pending])

  // Reveal the question as soon as it is queued, before a stream exists.
  // Starting that stream, receiving tokens and saving must not chase the reader.
  const pendingQuestion = pending?.question
  useLayoutEffect(() => {
    if (pendingQuestion) setPage({ from: Math.max(0, turns.length - batch), to: turns.length })
  }, [pendingQuestion, turns.length])
  const revealed = useRef<string | undefined | null>(null)
  useLayoutEffect(() => {
    const host = feed.current!
    if (
      revealed.current === null ||
      (pendingQuestion && end === turns.length && revealed.current !== pendingQuestion)
    ) {
      host.scrollTop = host.scrollHeight
      revealed.current = pendingQuestion
    }
    if (!pendingQuestion) revealed.current = undefined
    locate()
    const observer = new ResizeObserver(locate)
    observer.observe(messages.current!)
    observer.observe(host)
    return () => observer.disconnect()
  }, [locate, turns.length, end, pendingQuestion])

  useLayoutEffect(() => {
    if (!CSS.highlights) return
    const ranges: Range[] = []
    for (const note of chat.notes) {
      if (note.parent) continue
      const host = contentFor(feed.current!, note)
      const range = host && anchorRange(host, note)
      if (range) ranges.push(range)
    }
    CSS.highlights.set('notes', new Highlight(...ranges))
    return () => {
      CSS.highlights.delete('notes')
    }
  }, [chat.notes, page])
  useLayoutEffect(
    () => () => {
      clearTimeout(timeout.current)
      CSS.highlights?.delete('focus')
    },
    [],
  )

  function earlier() {
    const host = feed.current!,
      top = host.scrollTop,
      height = host.scrollHeight
    flushSync(() => setPage({ from: Math.max(0, from - batch), to }))
    host.scrollTop = top + host.scrollHeight - height
  }
  const reveal = useCallback(
    (index: number) => {
      if (index >= from && index < end) return
      const start = Math.max(0, Math.min(index - 3, turns.length - batch))
      flushSync(() => setPage({ from: start, to: start + batch }))
    },
    [from, end, turns.length],
  )
  const question = useCallback(
    (index: number) => {
      reveal(index)
      const host = feed.current!
      host.querySelector('article.user[data-index="' + index + '"]')?.scrollIntoView({ block: 'start' })
      mark(index)
    },
    [reveal],
  )
  function jump(anchor: Anchor) {
    const index = turns.findIndex((t) => t.id === anchor.at)
    if (index < 0) return
    reveal(index)
    const container = feed.current!
    const host = contentFor(container, anchor)
    if (!host) return
    const range = anchorRange(host, anchor)
    container.scrollTop +=
      (range || host).getBoundingClientRect().top -
      container.getBoundingClientRect().top -
      container.clientHeight * 0.32
    if (range && CSS.highlights) {
      CSS.highlights.set('focus', new Highlight(range))
      clearTimeout(timeout.current)
      timeout.current = window.setTimeout(() => CSS.highlights.delete('focus'), 2000)
    }
  }
  useImperativeHandle(ref, () => ({
    jump,
    current: () => turns[active]?.id,
    goTo(id) {
      const index = turns.findIndex((t) => t.id === id)
      if (index < 0) return
      question(index)
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
        feed.current
          ?.querySelector('article.user[data-index="' + index + '"]')
          ?.animate([{ backgroundColor: 'var(--hover)' }, { backgroundColor: 'transparent' }], 1200)
    },
  }))
  const branches = useMemo(() => new Map(chat.branches.map((b) => [b.id, b])), [chat.branches])
  const origin = branches.get(chat.branch)
  return (
    <div id="workspace">
      <section id="feed" tabIndex={0} ref={feed} onScroll={locate} aria-label="Переписка">
        {!turns.length && (
          <div id="empty">
            <span className="kepos-mark" aria-hidden />
            <h1>Какая мысль не даёт покоя?</h1>
            <p>Выделите фрагмент беседы, чтобы оставить заметку или начать ветку.</p>
          </div>
        )}
        {from > 0 && (
          <button id="earlier" className="more" onClick={earlier}>
            ↑ Предыдущие вопросы · {from}
          </button>
        )}
        <div id="messages" ref={messages}>
          {turns.slice(from, end).map((turn, i) => {
            const index = i + from
            const fork = branches.get(turn.branch)
            return (
              <Fragment key={index}>
                {fork && turns[index - 1]?.branch !== turn.branch && (
                  <div className="wrap origin">
                    <small>ВЕТКА</small>
                    <strong>{fork.title}</strong>
                    <p>{fork.quote}</p>
                    <button className="minor" onClick={() => jump(fork)}>
                      ↑ К исходной цитате
                    </button>
                  </div>
                )}
                <Exchange turn={turn} index={index} actions={actions} />
              </Fragment>
            )
          })}
        </div>
        {end < turns.length && (
          <button
            id="later"
            className="more"
            onClick={() => {
              setPage({ from, to: end + batch })
            }}
          >
            Ещё вопросы · {turns.length - end} ↓
          </button>
        )}
        {origin && end === turns.length && turns.at(-1)?.branch !== chat.branch && (
          <div id="fork" className="wrap">
            <small>НОВАЯ ВЕТКА</small>
            <strong>{origin.title}</strong>
            <p>{origin.quote}</p>
            <button onClick={() => jump(origin)}>↑ К выделенному фрагменту</button>
          </div>
        )}
      </section>
      <QuestionMap turns={turns} active={active} jump={question} />
      {below && (
        <button
          id="bottom"
          onClick={() => {
            reveal(turns.length - 1)
            feed.current!.scrollTop = feed.current!.scrollHeight
          }}
        >
          К последнему ↓
        </button>
      )}
      <SelectionMenu feed={feed} actions={actions} />
    </div>
  )
})
