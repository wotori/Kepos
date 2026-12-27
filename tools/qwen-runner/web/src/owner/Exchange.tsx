import { Usage, LiveUsage } from '../components/Energy'
import { memo, useRef } from 'react'
import type { Anchor } from '../api/owner'
import type { Pending } from '../state/threads'
import { CopyAnswer } from '../components/CopyAnswer'
import { CopyLink } from './Bookmarks'
import { Thinking } from './Thinking'
import { Markdown, Streaming } from '../markdown/Markdown'
import type { Actions } from './Editor'

type Props = { insights?: Anchor[]; turn: Pending; index: number; actions: Actions; trace?: Pending['trace'] }
function Message({ turn, index, actions, side, insights, trace }: Props & { side: Anchor['side'] }) {
  const host = useRef<HTMLDivElement>(null)
  const user = side === 'question'
  const stars = insights?.filter((n) => n.side === side)
  const label = user
    ? (turn.model === '' ? 'ИМПОРТ  ' : 'ВОПРОС  ') + String(index + 1).padStart(2, '0')
    : turn.model === 'llama'
      ? 'LLAMA.CPP'
      : turn.model?.replace(/^llama:[a-f0-9]{24}:/, 'LLAMA.CPP · ').replace('ollama:', 'OLLAMA · ') ||
        'ОТВЕТ ИЗ ФАЙЛА'
  function anchor(): Anchor {
    const text = host.current!.textContent
    return {
      at: turn.id,
      side,
      start: text.length - text.trimStart().length,
      quote: text.trim().slice(0, 500),
    }
  }
  return (
    <article className={user ? 'user' : 'answer'} data-index={index} data-at-branch={turn.branch}>
      <div className="wrap">
        <div className="meta">
          <small title={label}>
            {stars?.length ? (
              <span className="insight-star" title={'Инсайтов · ' + stars.length} aria-label="Инсайт">
                ★
              </span>
            ) : null}
            {user || !turn.model ? (
              label
            ) : (
              <>
                <b>ОТВЕТ</b>
                <span className="answer-model">{label}</span>
              </>
            )}
          </small>
          <CopyLink turn={turn.id} side={side} />
          <button
            className="minor"
            disabled={turn.id === 'unsaved'}
            onClick={() => actions.annotate(anchor())}
          >
            ＋ Заметка
          </button>
          <button className="minor" disabled={turn.id === 'unsaved'} onClick={() => actions.fork(anchor())}>
            ⑂ Ветка
          </button>
        </div>
        <div ref={host} className="content" data-at={turn.id} data-side={side}>
          {user ? (
            turn.question
          ) : turn.stream ? (
            <Streaming answer={turn.stream} />
          ) : (
            <Markdown text={turn.answer} />
          )}
        </div>
        {!user && <Thinking stream={turn.stream} trace={trace ?? turn.trace} />}
        {!user && (turn.stream ? <LiveUsage stream={turn.stream} /> : <Usage data={turn.energy} />)}
        {!user && !turn.stream && turn.id !== 'unsaved' && turn.answer && <CopyAnswer text={turn.answer} />}
      </div>
    </article>
  )
}

export const Exchange = memo(function Exchange(props: Props) {
  return (
    <>
      <Message {...props} side="question" />
      <Message {...props} side="answer" />
    </>
  )
})
