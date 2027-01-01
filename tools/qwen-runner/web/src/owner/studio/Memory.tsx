import { useState } from 'react'
import { tr } from '../../i18n'
import type { Project } from '../../api/owner'
import type { MemoryRecord, Source, StudioRequest } from '../../api/studio'

type Props = {
  items: MemoryRecord[]
  projects: Project[]
  visit: (source: Source) => void
  act: (request: StudioRequest) => void
  busy: boolean
}
function MemoryItem({ item, items, projects, visit, act, busy }: Props & { item: MemoryRecord }) {
  const [edit, show] = useState(false)
  const [key, name] = useState(item.key)
  const [value, setValue] = useState(item.value)
  const [project, setScope] = useState(item.project)
  const target = { id: item.id, revision: item.revision }
  const pending = item.status === 'pending'
  const prior = items.find((n) => n.id === item.replaces)
  const scope = (id?: string | null) =>
    id ? (projects.find((p) => p.id === id)?.name ?? tr('Только для проекта')) : tr('Все проекты')
  return (
    <article>
      <div className="sg-inline">
        <code>{scope(item.project)}</code>
        {item.archived ? (
          <span>{tr('В архиве')}</span>
        ) : (
          <button
            className="sg-source"
            onClick={() => visit({ id: item.chat, branch: item.branch, turn: item.turn, side: 'question' })}
          >
            {item.title || tr('К вопросу')} ↗
          </button>
        )}
      </div>
      {edit ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            act({ action: 'edit', ...target, key: key.trim(), value: value.trim(), project })
          }}
        >
          <label>
            {tr('Ключ')}
            <input type="text" required maxLength={64} value={key} onChange={(e) => name(e.target.value)} />
          </label>
          <label>
            {tr('Значение')}
            <input
              type="text"
              required
              maxLength={512}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
          <label>
            {tr('Где использовать')}
            <select value={project ?? ''} onChange={(e) => setScope(e.target.value || null)}>
              <option value="">{scope(null)}</option>
              {item.sourceProject && <option value={item.sourceProject}>{scope(item.sourceProject)}</option>}
            </select>
          </label>
          <div className="sg-actions">
            <button type="submit" className="sg-primary" disabled={busy || !key.trim() || !value.trim()}>
              {tr('На проверку')}
            </button>
            <button type="button" disabled={busy} onClick={() => show(false)}>
              {tr('Отмена')}
            </button>
          </div>
        </form>
      ) : (
        <>
          <h4>{item.key}</h4>
          <p>{item.value}</p>
          {item.replaces != null && (
            <small>
              {tr('Заменит прежнее значение')}
              {prior ? ' · ' + prior.value : ''}
            </small>
          )}
          <blockquote>{item.source}</blockquote>
          <div className="sg-actions">
            {pending && !item.archived && (
              <button
                className="sg-primary"
                disabled={busy}
                onClick={() => act({ action: 'approve', ...target })}
              >
                {tr('Подтвердить')}
              </button>
            )}
            {!item.archived && (
              <button disabled={busy} onClick={() => show(true)}>
                {tr('Исправить')}
              </button>
            )}
            {pending ? (
              <button disabled={busy} onClick={() => act({ action: 'reject', ...target })}>
                {tr('Отклонить')}
              </button>
            ) : (
              <button
                disabled={busy}
                className="sg-delete"
                onClick={() => {
                  if (window.confirm(tr('Забыть запись? Исходное сообщение останется в чате.')))
                    act({ action: 'forget', ...target })
                }}
              >
                {tr('Забыть')}
              </button>
            )}
          </div>
        </>
      )}
    </article>
  )
}

export function Memory(props: Props) {
  const [query, filter] = useState('')
  const rows = props.items.filter((item) =>
    [item.key, item.value, item.title].some((v) => v.toLowerCase().includes(query.trim().toLowerCase())),
  )
  return (
    <div className="sg-scroll">
      <div className="sg-memory">
        <div className="sg-inline">
          <p>
            {tr(
              'Ассистент использует только подтверждённые записи. Изменённые записи снова требуют проверки.',
            )}
          </p>
          <input
            type="search"
            aria-label={tr('Поиск в памяти')}
            placeholder={tr('Поиск в памяти')}
            value={query}
            onChange={(e) => filter(e.target.value)}
          />
        </div>
        <div className="sg-columns">
          {(['pending', 'approved'] as const).map((status) => {
            const entries = rows.filter((m) => m.status === status)
            return (
              <div key={status}>
                <h3>
                  {status === 'pending' ? tr('На проверке') : tr('Запомнено')} · {entries.length}
                </h3>
                {entries.length === 0 && (
                  <p>
                    {status === 'pending' ? tr('Нет новых предложений') : tr('Нет подтверждённых записей')}
                  </p>
                )}
                {entries.map((item) => (
                  <MemoryItem key={item.id + '/' + item.revision} {...props} item={item} />
                ))}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
