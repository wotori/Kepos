import { tr } from '../i18n'
import type { FeedSection } from './feedSections'
import type { Anchor } from '../api/owner'

type Props = {
  section: FeedSection
  current: boolean
  showSource: boolean
  parent?: string
  question: (index: number) => void
  jump: (anchor: Anchor) => void
}
export function BranchDivider({ section, current, showSource, parent, question, jump }: Props) {
  const { title, start, end, fork, level } = section
  const empty = start === end
  return (
    <>
      <div className={fork ? 'branch-divider origin' : 'branch-divider'}>
        <div className="wrap">
          <button
            type="button"
            disabled={empty}
            aria-label={
              empty
                ? title
                : tr('К началу ·') + ' ' + title + (fork ? ' ' + tr('· уровень') + ' ' + level : '')
            }
            title={empty ? tr('Ветка без вопросов') : tr('К началу ·') + ' ' + title}
            onClick={() => question(start)}
          >
            {fork && (
              <>
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  aria-hidden="true"
                >
                  <circle cx="4" cy="3" r="1.65" />
                  <circle cx="4" cy="13" r="1.65" />
                  <circle cx="12" cy="3" r="1.65" />
                  <path d="M4 4.7v6.6M4 11c0-5 8-1 8-6.3" />
                </svg>
                <small>
                  {tr('Уровень') + ' '}
                  {String(level).padStart(2, '0')}
                </small>
              </>
            )}
            <strong>{title}</strong>
            {!empty && <span aria-hidden="true">↑</span>}
          </button>
          {current && <small className="branch-current">{tr('Текущая')}</small>}
        </div>
      </div>
      {fork && showSource && (
        <div className="branch-source wrap" id={empty ? 'fork' : undefined}>
          <button onClick={() => jump(fork)} title={fork.quote}>
            <span>
              {fork.variant
                ? tr('Для сравнения')
                : fork.side === 'answer'
                  ? tr('Из ответа')
                  : tr('Из вопроса')}{' '}
              · {parent} ↗
            </span>
            <span>{fork.quote}</span>
          </button>
        </div>
      )}
    </>
  )
}
