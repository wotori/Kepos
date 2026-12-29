import { tr, useLanguage } from '../i18n'
import { markerOf } from '../../../client/markers.mjs'
import { useFollowStream } from '../components/useFollowStream'
import {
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
import type { Anchor, Conversation, Note } from '../api/owner'
import type { Pending, Threads } from '../state/threads'
import type { Actions } from './Editor'
import { feedSections } from './feedSections'
import { BranchDivider } from './BranchDivider'
import { Exchange } from './Exchange'
import { QuestionMap } from './QuestionMap'
import { SelectionMenu, anchorRange, contentFor } from './selection'

const batch = 24
export type Navigation = {
  current: () => string | undefined
  goTo: (id: string, side?: Anchor['side']) => void
  jump: (anchor: Anchor) => void
}
type Props = {
  chat: Conversation
  pending?: Pending
  actions: Actions
  ref: Ref<Navigation>
  traceFor?: Threads['traceFor']
  continueAnswer?: Threads['continueAnswer']
}

// Keep the question map complete. Only mount a page of expensive answers
// until the reader requests adjacent history or jumps to another question.
export const Feed = memo(function Feed({ chat, pending, actions, ref, traceFor, continueAnswer }: Props) {
  const lang = useLanguage()
  const turns = useMemo<Pending[]>(
    () =>
      pending
        ? pending.id === chat.turns.at(-1)?.id
          ? [...chat.turns.slice(0, -1), pending]
          : [...chat.turns, pending]
        : chat.turns,
    [chat.turns, pending],
  )
  const { sections, byBranch } = useMemo(() => feedSections(chat, turns), [chat, turns, lang])
  const insights = useMemo(() => {
    const grouped = new Map<string, Note[]>()
    for (const note of chat.notes)
      if (note.insight) {
        const entries = grouped.get(note.at) ?? []
        entries.push(note)
        grouped.set(note.at, entries)
      }
    for (const entries of grouped.values())
      entries.sort((a, b) => (a.side === b.side ? a.start - b.start : a.side === 'question' ? -1 : 1))
    return grouped
  }, [chat.notes])
  const branched = chat.branch !== 'root'
  const [page, setPage] = useState(() => ({ from: Math.max(0, turns.length - batch), to: turns.length }))
  const [active, mark] = useState(0)
  const [below, setBelow] = useState(false)
  const feed = useRef<HTMLElement>(null)
  const messages = useRef<HTMLDivElement>(null)
  const thoughts = useRef(new Map<Note, Range>())
  useFollowStream(feed, pending?.stream)
  const timeout = useRef<number>(undefined)
  const { to } = page
  const from = page.from < turns.length ? page.from : Math.max(0, turns.length - batch)
  const end = Math.min(turns.length, to)
  const reading = useRef<{ width: number; pinnedAt?: number }>({ width: 0 })
  const locate = useCallback(() => {
    const host = feed.current!
    // A width change rewraps old answers. Keep the last question current
    // only if the reader was already at the end of a completed conversation.
    const width = host.clientWidth
    // A scroll or focus-mode adjustment may precede its scroll event.
    if (reading.current.pinnedAt === host.scrollTop && width !== reading.current.width && !pending)
      host.scrollTop = host.scrollHeight
    const remaining = host.scrollHeight - host.scrollTop - host.clientHeight
    reading.current = {
      width,
      pinnedAt: remaining <= 1 && end === turns.length && !pending ? host.scrollTop : undefined,
    }
    const bottom = remaining < 50
    setBelow(!bottom || end < turns.length)
    const top = host.getBoundingClientRect().top + 44
    let current = from
    // The divider and quote are part of the first question, even when its
    // message is still below the sticky title.
    for (const row of host.querySelectorAll<HTMLElement>('.feed-section, article.user')) {
      if (row.getBoundingClientRect().top >= top) break
      const index = Number(row.dataset.index ?? row.dataset.start)
      if (index >= from && index < end) current = index
    }
    mark(bottom && host.scrollTop > 0 && end === turns.length ? end - 1 : current)
  }, [from, end, turns.length, pending])

  // Reveal the question as soon as it is queued, before a stream exists.
  // Streaming follows new lines only while the reader stays at the bottom.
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
    const ranges = new Map<string, Highlight>()
    const visible = thoughts.current
    // A separate comment on the exact same words must not override the
    // thought's colour or bring back an underline the reader turned off.
    const quoteKey = ({ at, side, start, quote }: Anchor) => JSON.stringify([at, side, start, quote])
    const starred = new Set(chat.notes.filter((n) => n.insight).map(quoteKey))
    const marked = new Set(chat.notes.filter((n) => !n.parent && markerOf(n) !== 'note').map(quoteKey))
    for (const note of chat.notes) {
      if (note.parent || (markerOf(note) === 'note' && marked.has(quoteKey(note)))) continue
      const host = contentFor(feed.current!, note)
      const range = host && anchorRange(host, note)
      const marker = markerOf(note)
      if (!range) continue
      if (marker !== 'note') visible.set(note, range)
      const shade = starred.has(quoteKey(note)) ? 'insight' : marker === 'note' ? 'notes' : marker
      const key = shade + (note.underline === false ? '-fill' : '')
      if (!ranges.has(key)) ranges.set(key, new Highlight())
      ranges.get(key)!.add(range)
    }
    for (const [key, group] of ranges) CSS.highlights.set(key, group)
    return () => {
      visible.clear()
      for (const key of ranges.keys()) CSS.highlights.delete(key)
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
      const start = branched && byBranch.get(turns[index].branch)?.start === index
      const target = start
        ? '.feed-section[data-start="' + index + '"]'
        : 'article.user[data-index="' + index + '"]'
      host.querySelector(target)?.scrollIntoView({ block: 'start' })
      mark(index)
    },
    [reveal, branched, byBranch, turns],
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
    goTo(id, side = 'question') {
      const index = turns.findIndex((t) => t.id === id)
      if (index < 0) return
      if (side === 'answer') reveal(index)
      else question(index)
      const article = feed.current?.querySelector(
        'article.' + (side === 'answer' ? 'answer' : 'user') + '[data-index="' + index + '"]',
      )
      if (side === 'answer') article?.scrollIntoView({ block: 'start' })
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
        article?.animate([{ backgroundColor: 'var(--hover)' }, { backgroundColor: 'transparent' }], 1200)
    },
  }))
  return (
    <div id="workspace">
      <section id="feed" tabIndex={0} ref={feed} onScroll={locate} aria-label={tr('Переписка')}>
        {!turns.length && (
          <div id="empty">
            <span className="kepos-mark" aria-hidden />
            <h1>{tr('Какая мысль не даёт покоя?')}</h1>
            <p>{tr('Выделите фрагмент беседы, чтобы оставить заметку или начать ветку.')}</p>
          </div>
        )}
        {from > 0 && (
          <button id="earlier" className="more" onClick={earlier}>
            {tr('↑ Предыдущие вопросы ·') + ' '}
            {from}
          </button>
        )}
        <div id="messages" ref={messages}>
          {sections.map((section) => {
            const { id, level, start, end: stop, fork } = section
            const first = Math.max(start, from)
            const last = Math.min(stop, end)
            if (start === stop ? end !== turns.length : first >= last) return null
            return (
              <div
                key={id}
                className={branched ? 'feed-section' : undefined}
                data-start={start}
                data-tone={branched ? level % 5 : undefined}
              >
                {branched && (
                  <BranchDivider
                    section={section}
                    current={id === chat.branch}
                    showSource={start >= from}
                    parent={fork && byBranch.get(fork.parent)?.title}
                    question={question}
                    jump={jump}
                  />
                )}
                {turns.slice(first, last).map((turn, i) => (
                  <Exchange
                    key={turn.rowKey ?? turn.id}
                    insights={insights.get(turn.id)}
                    turn={turn}
                    trace={traceFor?.(chat.id, turn.id)}
                    continueAnswer={
                      turn.branch === chat.branch && turn === chat.turns.at(-1) ? continueAnswer : undefined
                    }
                    index={first + i}
                    actions={actions}
                  />
                ))}
              </div>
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
            {tr('Ещё вопросы ·') + ' '}
            {turns.length - end} ↓
          </button>
        )}
      </section>
      <QuestionMap
        insights={insights}
        jumpInsight={jump}
        turns={turns}
        active={active}
        jump={question}
        sections={branched ? byBranch : undefined}
      />
      {below && (
        <button
          id="bottom"
          onClick={() => {
            reveal(turns.length - 1)
            feed.current!.scrollTop = feed.current!.scrollHeight
          }}
        >
          {tr('К последнему ↓')}
        </button>
      )}
      <SelectionMenu feed={feed} actions={actions} notes={chat.notes} thoughts={thoughts} />
    </div>
  )
})
