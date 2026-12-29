import { nativeHost } from '../api/native'
import { tr } from '../i18n'
import { chatDate, newestFirst } from './chronology'
import { useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import type { Project, Summary } from '../api/owner'
import { describe } from '../api/transport'
import type { Actions } from './Editor'
import './projects.css'

function FolderIcon() {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
    >
      <path d="M2.5 6a2 2 0 0 1 2-2h5l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2z" />
    </svg>
  )
}

export function ProjectBadge({ projects, project }: { projects: Project[]; project?: string }) {
  const current = project && projects.find((p) => p.id === project)
  return current ? (
    <div className="project-badge">
      <FolderIcon />
      <span>{current.name}</span>
    </div>
  ) : null
}

type Props = {
  projects: Project[]
  chats: Summary[]
  branch: string
  active: string
  query: string
  filter?: string
  scope: string
  choose: (scope: string) => void
  busy: boolean
  manage: Actions['project']
  move: (chat: string, project: string) => Promise<unknown>
  fresh: (project: string) => void
  clear: () => void
  render: (chat: Summary, date: ReturnType<typeof chatDate>, project?: string) => ReactNode
}

// The browser drag payload is only a marker. Conversation IDs and titles
// never leave this sidebar, and other tabs cannot initiate a move here.
const dragType = 'application/x-kepos-chat'
const batch = 60
function Rows({
  rows,
  active,
  render,
  names,
}: Pick<Props, 'active' | 'render'> & { rows: Summary[]; names: Map<string, string> }) {
  const [limit, setLimit] = useState(batch)
  const shown = rows.slice(0, limit)
  const selected = rows.find((c) => c.id === active)
  // A deep link into older history must not float that chat above newer days.
  if (selected && !shown.includes(selected)) shown.push(selected)
  const days = new Map<string, ReactNode[]>()
  for (const chat of shown) {
    const date = chatDate(chat)
    const group = days.get(date.day) ?? []
    group.push(render(chat, date, chat.project ? names.get(chat.project) : undefined))
    days.set(date.day, group)
  }
  return (
    <>
      {Array.from(days, ([day, items]) => (
        <section key={day} className="history-group">
          <h3 className="history-day">{day}</h3>
          {items}
        </section>
      ))}
      {rows.length > shown.length && (
        <button className="more" onClick={() => setLimit(limit + batch)}>
          {tr('Ещё беседы ·') + ' '}
          {rows.length - shown.length}
        </button>
      )}
    </>
  )
}

export function ProjectList({
  projects,
  chats,
  active,
  branch,
  query,
  filter,
  scope,
  choose,
  busy,
  manage,
  move,
  fresh,
  clear,
  render,
}: Props) {
  const pattern = query.trim().toLowerCase()
  const list = useRef<HTMLElement>(null)
  const [drag, setDrag] = useState<Summary>()
  const [over, setOver] = useState<string>()
  const [moving, setMoving] = useState(false)
  const [error, setError] = useState('')
  function start(event: DragEvent<HTMLElement>) {
    const id = (event.target as HTMLElement).dataset.chat
    if (!id) return
    const source = chats.find((c) => c.id === id)
    if (busy || moving || !source) return event.preventDefault()
    event.dataTransfer.effectAllowed = 'link'
    event.dataTransfer.setData(dragType, 'link')
    // Keep a previous error in place until drop so the target stays under the pointer.
    setDrag(source)
  }
  function end() {
    setDrag(undefined)
    setOver(undefined)
  }
  function destination(id: string) {
    if (!drag || busy || (drag.project ?? '') === id) return {}
    const source = drag.id
    function highlight(event: DragEvent<HTMLElement>) {
      if (!event.dataTransfer.types.includes(dragType)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'link'
      setOver(id)
    }
    return {
      'data-drop': over === id ? 'over' : 'ready',
      onDragEnter: highlight,
      onDragOver: highlight,
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        setOver((old) => (old === id ? undefined : old))
      },
      async onDrop(event: DragEvent<HTMLElement>) {
        if (event.dataTransfer.getData(dragType) !== 'link') return
        event.preventDefault()
        end()
        setError('')
        setMoving(true)
        try {
          await move(source, id)
          if (scope) choose('')
        } catch (cause) {
          setError(describe(cause))
        } finally {
          setMoving(false)
        }
      },
    }
  }
  const { names, matches, counts } = useMemo(() => {
    const names = new Map(projects.map((p) => [p.id, p.name]))
    const counts = new Map<string, number>()
    const matches = chats
      .filter((chat) => {
        const key = chat.project ?? ''
        if (
          pattern &&
          !names.get(key)?.toLowerCase().includes(pattern) &&
          !chat.label.toLowerCase().includes(pattern) &&
          !chat.branches.some((b) => b.title.toLowerCase().includes(pattern))
        )
          return false
        counts.set(key, (counts.get(key) ?? 0) + 1)
        return true
      })
      .sort(newestFirst)
    return { names, matches, counts }
  }, [projects, chats, pattern])
  const rows = useMemo(
    () => (scope ? matches.filter((chat) => (chat.project ?? 'none') === scope) : matches),
    [matches, scope],
  )
  useLayoutEffect(() => {
    if (active) list.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' })
  }, [active, branch, scope, pattern, filter])
  return (
    <nav
      id="sessions"
      ref={list}
      aria-label={tr('Беседы')}
      onDragStart={start}
      onDragEnd={end}
      aria-busy={moving}
    >
      {error && <p role="alert">{error}</p>}
      <button
        className="new-project"
        disabled={busy}
        onClick={() =>
          manage(undefined, () => {
            clear()
            if (list.current) list.current.scrollTop = 0
          })
        }
      >
        <FolderIcon />
        {' ' + tr('Новый проект') + ' '}
        <span aria-hidden>＋</span>
      </button>
      {projects.map((p) => {
        const count = counts.get(p.id) ?? 0
        if (
          !drag &&
          scope !== p.id &&
          (filter || pattern) &&
          !count &&
          !(pattern && p.name.toLowerCase().includes(pattern))
        )
          return null
        return (
          <section className="project" key={p.id} {...destination(p.id)}>
            <div className="project-row">
              <button
                className="folder-name"
                aria-pressed={scope === p.id}
                title={scope === p.id ? tr('Показать все чаты') : tr('Только проект «') + p.name + '»'}
                onClick={() => choose(scope === p.id ? '' : p.id)}
              >
                <FolderIcon />
                <span>{p.name}</span>
                <small>{count}</small>
              </button>
              <button
                disabled={busy}
                aria-label={tr('Новая беседа в проекте «') + p.name + '»'}
                title={tr('Новая беседа в проекте «') + p.name + '»'}
                onClick={() => fresh(p.id)}
              >
                ＋
              </button>
              <button
                disabled={busy}
                hidden={nativeHost}
                aria-label={tr('Настройки проекта «') + p.name + '»'}
                title={tr('Настройки проекта «') + p.name + '»'}
                onClick={() => manage(p)}
              >
                …
              </button>
            </div>
          </section>
        )
      })}
      {projects.length > 0 && (
        <div className="history-scope" role="group" aria-label={tr('Фильтр проектов')}>
          <button aria-pressed={!scope} onClick={() => choose('')}>
            {tr('Все чаты') + ' '}
            <span>{matches.length}</span>
          </button>
          <button
            className="unassigned"
            aria-pressed={scope === 'none'}
            onClick={() => choose(scope === 'none' ? '' : 'none')}
            {...destination('')}
          >
            {tr('Без проекта') + ' '}
            <span>{counts.get('') ?? 0}</span>
          </button>
        </div>
      )}
      <Rows key={JSON.stringify([pattern, scope, filter])} {...{ rows, active, render, names }} />
      {!rows.length && (
        <p>
          {pattern || filter
            ? tr('Нет совпадений.')
            : scope
              ? tr('Здесь пока нет бесед.')
              : tr('Здесь появятся беседы и ветки.')}
        </p>
      )}
    </nav>
  )
}
