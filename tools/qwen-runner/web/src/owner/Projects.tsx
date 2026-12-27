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
  busy: boolean
  manage: Actions['project']
  move: (chat: string, project: string) => Promise<unknown>
  fresh: (project: string) => void
  clear: () => void
  render: (chat: Summary) => ReactNode
}

// The browser drag payload is only a marker. Conversation IDs and titles
// never leave this sidebar, and other tabs cannot initiate a move here.
const dragType = 'application/x-kepos-chat'
const batch = 60
function Rows({ rows, active, render }: Pick<Props, 'active' | 'render'> & { rows: Summary[] }) {
  const [limit, setLimit] = useState(batch)
  const shown = rows.slice(0, limit)
  const selected = rows.find((c) => c.id === active)
  if (selected && !shown.includes(selected)) shown.unshift(selected)
  return (
    <>
      {shown.map(render)}
      {rows.length > shown.length && (
        <button className="more" onClick={() => setLimit(limit + batch)}>
          Ещё беседы · {rows.length - shown.length}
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
  busy,
  manage,
  move,
  fresh,
  clear,
  render,
}: Props) {
  const pattern = query.trim().toLowerCase()
  const filtered = !!filter
  const [collapsed, setCollapsed] = useState(new Set<string>())
  useLayoutEffect(() => {
    setCollapsed(new Set())
  }, [filter, pattern])
  const [expanded, setExpanded] = useState(new Set<string>())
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
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(dragType, 'move')
    setError('')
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
      event.dataTransfer.dropEffect = 'move'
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
        if (event.dataTransfer.getData(dragType) !== 'move') return
        event.preventDefault()
        end()
        setMoving(true)
        try {
          await move(source, id)
          if (id) expand(id)
          if (pattern && !filtered) clear()
        } catch (cause) {
          setError(describe(cause))
        } finally {
          setMoving(false)
        }
      },
    }
  }
  const { groups, current } = useMemo(() => {
    const folders = new Map(projects.map((p) => [p.id, p.name.toLowerCase()]))
    const groups = new Map<string, Summary[]>([['', []]])
    if (!filtered) {
      for (const p of projects) if (p.name.toLowerCase().includes(pattern)) groups.set(p.id, [])
    }
    let current = ''
    for (const chat of chats) {
      const key = chat.project && folders.has(chat.project) ? chat.project : ''
      if (chat.id === active) current = key
      if (
        pattern &&
        !folders.get(key)?.includes(pattern) &&
        !chat.label.toLowerCase().includes(pattern) &&
        !chat.branches.some((b) => b.title.toLowerCase().includes(pattern))
      )
        continue
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(chat)
    }
    return { groups, current }
  }, [projects, chats, pattern, active, filtered])
  function expand(id: string) {
    setCollapsed((old) => {
      if (!old.has(id)) return old
      const next = new Set(old)
      next.delete(id)
      return next
    })
    setExpanded((old) => (old.has(id) ? old : new Set(old).add(id)))
  }
  useLayoutEffect(() => {
    if (current) expand(current)
  }, [active, current])
  const isOpen = (id: string) => (filtered ? !collapsed.has(id) : !!pattern || expanded.has(id))
  const open = isOpen(current)
  useLayoutEffect(() => {
    if (active && (!current || open))
      list.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' })
  }, [active, branch, current, open, pattern])
  const other = groups.get('')!
  const emptyTarget = !filtered && !pattern && !other.length && projects.length > 0 && chats.length > 0
  return (
    <nav id="sessions" ref={list} aria-label="Беседы" onDragStart={start} onDragEnd={end} aria-busy={moving}>
      {error && <p role="alert">{error}</p>}
      <button
        className="new-project"
        disabled={busy}
        onClick={() =>
          manage(undefined, (id) => {
            clear()
            expand(id)
            if (list.current) list.current.scrollTop = 0
          })
        }
      >
        <FolderIcon /> Новый проект <span aria-hidden>＋</span>
      </button>
      {projects.map((p) => {
        const rows = groups.get(p.id)
        if (!rows && !drag) return null
        const show = rows && isOpen(p.id)
        return (
          <section className="project" key={p.id} {...destination(p.id)}>
            <div className="project-row">
              <button
                className="folder-name"
                aria-expanded={show}
                title={p.name}
                onClick={() => {
                  if (pattern && !filtered) clear()
                  if (!show) expand(p.id)
                  else if (filtered) setCollapsed((old) => new Set(old).add(p.id))
                  else
                    setExpanded((old) => {
                      const next = new Set(old)
                      next.delete(p.id)
                      return next
                    })
                }}
              >
                <svg className="folder-caret" width="10" height="12" viewBox="0 0 10 12" aria-hidden="true">
                  <path d="M3 2 7 6 3 10" stroke="currentColor" strokeWidth="1.4" fill="none" />
                </svg>
                <FolderIcon />
                <span>{p.name}</span>
                <small>{rows?.length}</small>
              </button>
              <button
                disabled={busy}
                aria-label={'Новая беседа в проекте «' + p.name + '»'}
                title={'Новая беседа в проекте «' + p.name + '»'}
                onClick={() => {
                  expand(p.id)
                  fresh(p.id)
                }}
              >
                ＋
              </button>
              <button
                disabled={busy}
                aria-label={'Настройки проекта «' + p.name + '»'}
                title={'Настройки проекта «' + p.name + '»'}
                onClick={() => manage(p)}
              >
                …
              </button>
            </div>
            {show && (
              <div className="project-items">
                {rows.length ? (
                  <Rows key={pattern} {...{ rows, active, render }} />
                ) : (
                  <button className="minor" disabled={busy} onClick={() => fresh(p.id)}>
                    Начать беседу
                  </button>
                )}
              </div>
            )}
          </section>
        )
      })}
      {(other.length > 0 || emptyTarget || !!drag?.project) && (
        <div className="tag" data-empty={emptyTarget || undefined} {...destination('')}>
          {projects.length ? 'Без проекта' : 'История'}
        </div>
      )}
      <Rows key={pattern} rows={other} {...{ active, render }} />
      {!other.length && groups.size === 1 && (
        <p>{pattern ? 'Нет совпадений.' : 'Здесь появятся беседы и ветки.'}</p>
      )}
    </nav>
  )
}
