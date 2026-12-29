import { tr } from '../../i18n'
import { useLayoutEffect, useRef } from 'react'
import type { GraphData } from '../../api/owner'

export type Entry = GraphData['turns'][number]
export function excerpt(source: string, limit: number) {
  const clean = source
    .replace(/(^|\n)#{1,6}\s+/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(clean)
  return chars.length > limit
    ? chars
        .slice(0, limit - 1)
        .join('')
        .trimEnd() + '…'
    : clean
}

// Reserve the final line breaks while revealing individual graphemes. Keep a
// single, complete string for screen readers, independent of animation frames.
function Writing({ text, delay = 0, motion }: { text: string; delay?: number; motion: boolean }) {
  const node = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const line = node.current!
    if (!motion || !text) {
      line.textContent = text
      return
    }
    const letters =
      typeof Intl.Segmenter === 'function'
        ? Array.from(new Intl.Segmenter('ru', { granularity: 'grapheme' }).segment(text), (s) => s.segment)
        : Array.from(text)
    const start = performance.now() + delay
    const duration = Math.min(1750, letters.length * (delay ? 13 : 24))
    let frame = 0,
      n = 0
    line.textContent = ''
    function type(now: number) {
      const count = Math.floor(letters.length * Math.max(0, Math.min(1, (now - start) / duration)))
      if (count > n) {
        line.textContent = letters.slice(0, count).join('')
        line.classList.toggle('writing', count < letters.length)
        n = count
      }
      if (n < letters.length) frame = requestAnimationFrame(type)
    }
    frame = requestAnimationFrame(type)
    return () => {
      cancelAnimationFrame(frame)
      line.classList.remove('writing')
    }
  }, [text, motion, delay])
  return (
    <span className="walk-writing">
      <span className="walk-space">{text}</span>
      <span aria-hidden="true" ref={node} />
    </span>
  )
}

type Props = { turn: Entry; branch: string; motion: boolean; blocked: boolean; open: () => void }
export function WalkReader({ turn, branch, motion, blocked, open }: Props) {
  const insight = turn.ideas?.find((item) => item.insight)
  const question = excerpt(turn.question, 145)
  const answer = excerpt(turn.preview, 290)
  return (
    <div className="walk-reader">
      <div className="walk-passage">
        <div className="walk-eyebrow">
          {turn.insights ? <span>{tr('✦ Инсайт ·') + ' '}</span> : null}
          {branch}
        </div>
        <h3>
          <Writing text={question} motion={motion} />
        </h3>
        {answer && (
          <p>
            <Writing text={answer} delay={Math.min(860, question.length * 20)} motion={motion} />
          </p>
        )}
        {insight && <blockquote>{excerpt(insight.text, 110)}</blockquote>}
      </div>
      {blocked ? (
        <small>{tr('Дождитесь завершения ответа в открытой беседе.')}</small>
      ) : (
        <button className="walk-open" aria-label={tr('Открыть в чате')} onClick={open}>
          {tr('Открыть в чате') + ' '}
          <span>↗</span>
        </button>
      )}
    </div>
  )
}
