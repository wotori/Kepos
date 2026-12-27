import { lazy, Suspense, memo, useMemo, useState, useLayoutEffect } from 'react'
import { themes, type Branch, type Summary, type Target, type Theme } from '../api/owner'
import { shortcut, useShortcut } from './shortcuts'
import { TextBrightness } from './TextBrightness'
import { TreeTransfer } from './TreeTransfer'
import type { Threads } from '../state/threads'
import { navigationTree } from './BranchBar'
import type { Actions } from './Editor'

type TreeProps = {
  summary: Summary
  active?: string
  busy: boolean
  actions: Actions
  open: (target: Target) => void
}

const Tree = memo(function Tree({ summary, active, busy, actions, open }: TreeProps) {
  const [collapsed, set] = useState(new Set<string>())
  const { id, branches, label } = summary
  const { children, byId } = useMemo(() => navigationTree(branches), [branches])
  useLayoutEffect(() => {
    if (!active || active === 'root') return
    set((old) => {
      const next = new Set(old)
      let current = byId.get(active)?.parent
      for (let i = 0; current && i <= byId.size; i++) {
        next.delete(current)
        current = byId.get(current)?.parent
      }
      return next.size === old.size ? old : next
    })
  }, [active, byId])
  function toggle(branch: string) {
    set((old) => {
      const next = new Set(old)
      if (!next.delete(branch)) next.add(branch)
      return next
    })
  }
  function row({ id: branch, title, originalTitle }: Branch, depth: number) {
    const target = { id, branch },
      items = children.get(branch)
    const expanded = !collapsed.has(branch)
    const menu = 'Переименовать или удалить · ' + title
    return (
      <div key={branch}>
        <div className={'tree' + (active === branch ? ' active' : '')}>
          {items ? (
            <button
              className="toggle"
              aria-label="Свернуть или раскрыть ветки"
              aria-expanded={expanded}
              onClick={() => toggle(branch)}
            >
              {expanded ? '⌄' : '›'}
            </button>
          ) : depth > 0 ? (
            <small>↳</small>
          ) : null}
          <button
            className="title"
            title={originalTitle || title}
            aria-current={active === branch || undefined}
            disabled={busy && active === undefined}
            onClick={() => open(target)}
          >
            {title}
          </button>
          <button
            className="menu"
            title={menu}
            aria-label={menu}
            disabled={busy}
            onClick={() => actions.manage(target, originalTitle || title)}
          >
            …
          </button>
        </div>
        {items && expanded && (
          <div className={depth < 5 ? 'children' : ''}>{items.map((item) => row(item, depth + 1))}</div>
        )}
      </div>
    )
  }
  return row({ id: 'root', parent: '', title: label }, 0)
})

const Garden = lazy(() => import('./Garden'))
const batch = 60
type Props = Pick<TreeProps, 'actions' | 'open' | 'busy'> &
  Target & {
    bookmark?: React.ReactNode
    threads: Threads
    chats: Summary[]
    rememberBrightness?: boolean
    theme: Theme
    choose: (theme: Theme) => void
    hide: () => void
    fresh: () => void
    lock?: () => void
    guest: boolean
    invite?: () => void
  }
export const History = memo(function History({
  chats,
  threads,
  bookmark,
  id,
  branch,
  theme,
  rememberBrightness = false,
  choose,
  hide,
  fresh,
  guest,
  lock,
  invite,
  ...tree
}: Props) {
  const [garden, setGarden] = useState(false)
  function toggleGarden() {
    if (!garden) void threads.refresh()
    setGarden(!garden)
  }
  useShortcut('G', toggleGarden, garden ? 'garden' : undefined)
  const [transfer, setTransfer] = useState(false)
  const [limit, setLimit] = useState(batch)
  const [query, search] = useState('')
  const filtered = useMemo(() => {
    const pattern = query.trim().toLowerCase()
    if (!pattern) return chats
    return chats.filter(
      (c) =>
        c.label.toLowerCase().includes(pattern) ||
        c.branches.some((b) => b.title.toLowerCase().includes(pattern)),
    )
  }, [chats, query])
  // A search may open an old thread. Pin just that row when the filter
  // clears instead of mounting the entire intervening history.
  const shown = filtered.slice(0, limit)
  const selected = filtered.find((c) => c.id === id)
  if (selected && !shown.includes(selected)) shown.unshift(selected)
  const remaining = filtered.length - shown.length
  return (
    <aside id="history">
      <div className="brand">
        <span className="kepos-mark" aria-hidden />
        <span className="wordmark">Kepos</span>
        <button className="icon" id="hideHistory" aria-label="Скрыть историю" onClick={hide}>
          ‹
        </button>
      </div>
      <div className="history-actions">
        <button
          id="fresh"
          disabled={tree.busy}
          onClick={() => {
            search('')
            fresh()
          }}
        >
          ＋ Новая беседа
        </button>
        <button
          id="openGarden"
          aria-haspopup="dialog"
          title={'Все беседы в саду · ' + shortcut('G')}
          aria-keyshortcuts={shortcut('G')}
          onClick={toggleGarden}
        >
          <svg
            width="17"
            height="18"
            viewBox="0 0 18 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            aria-hidden="true"
          >
            <path d="M9 19V4M9 16C9 11 3 13 3 8M9 12C9 8 15 11 15 5" />
            <circle cx="3" cy="7" r="1.5" />
            <circle cx="9" cy="3" r="1.5" />
            <circle cx="15" cy="4" r="1.5" />
          </svg>
          Сад
        </button>
      </div>
      {garden && (
        <Suspense fallback={null}>
          <Garden
            chats={chats}
            current={{ id, branch }}
            busy={tree.busy}
            close={() => setGarden(false)}
            visit={(target) => {
              setGarden(false)
              search('')
              tree.open(target)
            }}
          />
        </Suspense>
      )}
      <button
        className="minor"
        id="transfer"
        aria-haspopup="dialog"
        disabled={tree.busy}
        onClick={() => setTransfer(true)}
      >
        Импорт и экспорт дерева
      </button>
      {bookmark}
      {transfer && (
        <TreeTransfer
          threads={threads}
          id={id}
          close={() => setTransfer(false)}
          imported={() => search('')}
        />
      )}
      {chats.length > 12 || query ? (
        <input
          id="search"
          aria-label="Поиск по названиям"
          placeholder="Поиск по названиям"
          type="search"
          value={query}
          onChange={(e) => {
            setLimit(batch)
            search(e.target.value)
          }}
        />
      ) : (
        <div className="tag">ИСТОРИЯ</div>
      )}
      <nav id="sessions" aria-label="Беседы">
        {shown.map((summary) => (
          <Tree
            key={summary.id}
            summary={summary}
            active={summary.id === id ? branch : undefined}
            {...tree}
          />
        ))}
        {remaining > 0 && (
          <button className="more" onClick={() => setLimit(limit + batch)}>
            Ещё беседы · {remaining}
          </button>
        )}
        {!filtered.length && <p>{chats.length ? 'Нет совпадений.' : 'Здесь появятся беседы и ветки.'}</p>}
      </nav>
      <footer>
        <label htmlFor="theme">Тема</label>
        <select id="theme" value={theme} onChange={(e) => choose(e.target.value as Theme)}>
          {Object.entries(themes).map(([key, name]) => (
            <option key={key} value={key}>
              {name}
            </option>
          ))}
        </select>
        <div id="swatches" role="group" aria-label="Быстрый выбор темы">
          {Object.entries(themes).map(([key, name]) => (
            <button
              key={key}
              className="swatch"
              data-theme={key}
              title={name}
              aria-label={name}
              aria-pressed={theme === key}
              onClick={() => choose(key as Theme)}
            />
          ))}
        </div>
        <TextBrightness theme={theme} remember={rememberBrightness} />
        {lock ? (
          <button id="remoteLock" onClick={lock}>
            Заблокировать вкладку
          </button>
        ) : (
          invite && (
            <button id="invite" className={guest ? 'active' : ''} aria-haspopup="dialog" onClick={invite}>
              {guest ? 'Гостевой чат активен' : 'Гостевой доступ'}
            </button>
          )
        )}
        <p>
          {lock ? 'Домашний Mac · Tailscale' : invite ? 'На этом Mac' : 'До перезагрузки вкладки'} · контекст
          до 12 последних пар сообщений
        </p>
      </footer>
    </aside>
  )
})
