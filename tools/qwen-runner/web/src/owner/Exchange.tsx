import { Usage, LiveUsage } from '../components/Energy'
import { memo, useRef, useState } from 'react'
import type { Anchor } from '../api/owner'
import type { Pending } from '../state/threads'
import { CopyAnswer } from '../components/CopyAnswer'
import { CopyLink } from './Bookmarks'
import { Thinking } from './Thinking'
import { Markdown, Streaming } from '../markdown/Markdown'
import type { Actions } from './Editor'
import { actionIntent } from '../../../kepos/action-intent.mjs'
import { ExecutionBadge } from './ExecutionBadge'

type Props = { insights?: Anchor[]; turn: Pending; index: number; actions: Actions; trace?: Pending['trace'] }

function ProgramPicker({ program }: { program: NonNullable<Actions['program']> }) {
  const [waiting, setWaiting] = useState(false)
  return (
    <div className="program-picker">
      <span>
        Выберите <code>{program.name}</code> на компьютере. Агент сможет читать и менять этот файл в этой
        ветке до перезапуска Kepos.
      </span>
      <button
        type="button"
        disabled={waiting}
        onClick={() => {
          setWaiting(true)
          void program.open().finally(() => setWaiting(false))
        }}
      >
        {waiting ? 'Выберите файл…' : 'Подключить файл'}
      </button>
    </div>
  )
}

function ExecutionActions({ turn, actions }: Pick<Props, 'turn' | 'actions'>) {
  const { execution, question } = turn
  const { onTransfer } = actions
  if (!onTransfer || !execution || !turn.model || turn.id === 'unsaved') return null
  if (execution.mode === 'chat' && actionIntent(question))
    return (
      <button type="button" className="minor" onClick={() => onTransfer(question, 'agent')}>
        Перенести в Агент
      </button>
    )
  if (execution.outcome === 'needs_input')
    return (
      <div className="execution-actions">
        {actions.program?.turn === turn.id && <ProgramPicker program={actions.program} />}
        <button type="button" className="minor" onClick={() => onTransfer(question, 'agent')}>
          Уточнить
        </button>
        <button type="button" className="minor" onClick={() => onTransfer(question, 'chat')}>
          Обсудить в чате
        </button>
      </div>
    )
  if (execution.outcome !== 'failed') return null
  return (
    <button type="button" className="minor" onClick={() => onTransfer(question, execution.mode)}>
      Вернуть запрос в поле ввода
    </button>
  )
}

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
                <ExecutionBadge
                  execution={turn.execution}
                  mode={turn.id === 'pending' || turn.id === 'unsaved' ? turn.mode : undefined}
                />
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
          {user && turn.id !== 'pending' && turn.id !== 'unsaved' && (
            <button
              type="button"
              className="minor delete-turn"
              aria-label="Удалить вопрос и ответ"
              title="Удалить вопрос и ответ"
              onClick={() => actions.removeTurn(turn.id)}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
              </svg>
            </button>
          )}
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
        {!user && !turn.stream && <ExecutionActions turn={turn} actions={actions} />}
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
