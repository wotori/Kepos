import { nativeHost } from '../api/native'
import { tr, useLanguage } from '../i18n'
import { viaCloudflare, ekzaTransport } from '../api/access'
import { lazy, Suspense, memo, useMemo, useState, useLayoutEffect } from 'react'
import type { Branch, Project, Summary, Target } from '../api/owner'
import { shortcut, useShortcut } from './shortcuts'
import { LibraryFilter, useLibraryFilter } from './LibraryFilter'
import { ReflectionMark } from './ChatReflection'
import type { chatDate } from './chronology'
import { ProjectList } from './Projects'
import { TreeTransfer } from './TreeTransfer'
import { ArtBox } from './ArtBox'
import type { Models } from './useModels'
import type { ArtBookmark } from './useArtStream'
import type { Threads } from '../state/threads'
import { navigationTree } from './BranchBar'
import type { Actions } from './Editor'

type TreeProps = {
  summary: Summary
  date: ReturnType<typeof chatDate>
  project?: string
  choose: (scope: string) => void
  transfer: (id: string) => void
  canDrag: boolean
  active?: string
  busy: boolean
  actions: Actions
  open: (target: Target) => void
}

const Tree = memo(function Tree({
  summary,
  date,
  project,
  choose,
  canDrag,
  active,
  busy,
  actions,
  open,
  transfer,
}: TreeProps) {
  useLanguage()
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
  function row({ id: branch, title, originalTitle, insights }: Branch, depth: number) {
    const target = { id, branch },
      items = children.get(branch)
    const expanded = !collapsed.has(branch)
    const menu =
      (depth === 0 ? tr('Настройки беседы ·') + ' ' : tr('Переименовать или удалить ·') + ' ') + title
    return (
      <div key={branch}>
        <div className={'tree' + (active === branch ? ' active' : '')}>
          {items ? (
            <button
              className="toggle"
              aria-label={tr('Свернуть или раскрыть ветки')}
              aria-expanded={expanded}
              onClick={() => toggle(branch)}
            >
              {expanded ? '⌄' : '›'}
            </button>
          ) : depth > 0 ? (
            <small>↳</small>
          ) : null}
          <div className="chat-name">
            <button
              className="chat-open"
              aria-label={title}
              aria-description={
                [depth === 0 ? date.title : '', insights ? tr('Инсайтов ·') + ' ' + insights : '']
                  .filter(Boolean)
                  .join(' · ') || undefined
              }
              draggable={canDrag && depth === 0}
              data-chat={canDrag && depth === 0 ? id : undefined}
              title={originalTitle || title}
              aria-current={active === branch || undefined}
              disabled={busy && active === undefined}
              onClick={() => open(target)}
            >
              <span className="title">
                {insights ? (
                  <span className="insight-star" aria-hidden title={tr('Инсайтов ·') + ' ' + insights}>
                    ★
                  </span>
                ) : null}
                {title}
              </span>
              {depth === 0 && date.time && (
                <span className="chat-info">
                  <time dateTime={date.iso} title={date.title}>
                    {date.time}
                  </time>
                </span>
              )}
            </button>
            {depth === 0 && project && (
              <button
                className="chat-project"
                title={tr('Только проект «') + project + '»'}
                onClick={() => choose(summary.project!)}
              >
                {project}
              </button>
            )}
          </div>
          {depth === 0 && <ReflectionMark chat={summary} />}
          <button
            className="menu"
            title={menu}
            aria-label={menu}
            disabled={busy}
            onClick={() => actions.manage(target, originalTitle || title, () => transfer(id))}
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
  return row({ id: 'root', parent: '', title: label, insights: summary.insights }, 0)
})

const ArtStream = lazy(() => import('./ArtStream'))
const Garden = lazy(() => import('./Garden'))
type Props = Pick<TreeProps, 'actions' | 'open' | 'busy'> &
  Target & {
    artHub?: Models
    artGuard?: (message: string) => void
    bookmark?: React.ReactNode
    visitTurn: (target: Target & { turn: string }) => void
    threads: Threads
    chats: Summary[]
    archive?: Summary[]
    hide: () => void
    projects: Project[]
    lock?: () => void
    guest: boolean
    persistent?: boolean
    invite?: () => void
  }
export const History = memo(function History({
  chats,
  archive,
  threads,
  bookmark,
  artHub,
  artGuard,
  visitTurn,
  id,
  branch,
  hide,
  projects,
  guest,
  persistent,
  lock,
  invite,
  ...tree
}: Props) {
  useLanguage()
  const [garden, setGarden] = useState(false)
  const [flowChoice, selectFlowModel] = useState<string>()
  const [stream, setStream] = useState(false)
  const [resume, remember] = useState<ArtBookmark>()
  const [reading, setReading] = useState(false)
  function toggleGarden() {
    if (!garden) void threads.refresh()
    setGarden(!garden)
  }
  useShortcut('G', toggleGarden, garden ? 'garden' : undefined)
  const [transfer, setTransfer] = useState<string>()
  const [query, search] = useState('')
  const [scope, choose] = useState('')
  useLayoutEffect(() => {
    if (scope && scope !== 'none' && !projects.some((p) => p.id === scope)) choose('')
  }, [scope, projects])
  const library = useLibraryFilter(chats)
  function clear() {
    choose('')
    search('')
    library.choose('')
  }
  function startDraft() {
    clear()
    if (matchMedia('(max-width: 920px)').matches) hide()
  }
  function fresh(project?: string) {
    clear()
    threads.fresh(project)
  }
  return (
    <aside id="history">
      <div className="history-actions">
        <button
          className="icon"
          id="hideHistory"
          aria-label={tr('Скрыть историю')}
          title={tr('Скрыть историю')}
          onClick={hide}
        >
          <svg
            width="17"
            height="17"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden
          >
            <rect x="1.75" y="3" width="16.5" height="14" rx="2.5" />
            <path d="M7 3v14" />
          </svg>
        </button>
        <button id="fresh" disabled={tree.busy} onClick={() => fresh()}>
          {tr('＋ Новая беседа')}
        </button>
        <button
          id="openGarden"
          aria-haspopup="dialog"
          title={tr('Все беседы в саду ·') + ' ' + shortcut('G')}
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
          {tr('Сад')}
        </button>
        {artHub && (
          <button id="openArtStream" aria-haspopup="dialog" onClick={() => setStream(true)}>
            <svg
              width="17"
              height="17"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path d="M1 6q4-4 9 0t9 0M1 10q4-4 9 0t9 0M1 14q4-4 9 0t9 0" />
            </svg>
            {tr('Поток')}
          </button>
        )}
        {artHub && (
          <button
            id="openArtBox"
            aria-haspopup="dialog"
            aria-label={tr('Избранные карточки')}
            title={tr('Избранные карточки')}
            onClick={() => setReading(true)}
          >
            ★
          </button>
        )}
      </div>
      {stream && artHub && (
        <Suspense fallback={null}>
          <ArtStream
            threads={threads}
            hub={artHub}
            choice={flowChoice}
            selectModel={selectFlowModel}
            guard={artGuard}
            resume={resume}
            fork={tree.actions.fork}
            close={() => {
              remember(undefined)
              setStream(false)
            }}
            started={(mark) => {
              remember(mark)
              setStream(false)
              startDraft()
            }}
          />
        </Suspense>
      )}
      {garden && (
        <Suspense fallback={null}>
          <Garden
            archive={archive}
            setArchived={(row, archived) => threads.setArchived(row, archived)}
            deleteChat={tree.actions.deleteChat}
            projects={projects}
            library={library}
            refresh={threads.refresh}
            api={threads.api}
            prune={tree.actions.prune}
            chats={chats}
            current={{ id, branch }}
            busy={tree.busy}
            close={() => setGarden(false)}
            visit={(target, turn?: string) => {
              setGarden(false)
              choose('')
              search('')
              if (!turn) return tree.open(target)
              threads.prepareVisit(target)
              visitTurn({ ...target, turn })
            }}
          />
        </Suspense>
      )}
      {reading && <ArtBox threads={threads} close={() => setReading(false)} started={startDraft} />}
      {(nativeHost || bookmark || chats.length > 12 || projects.length > 0 || query) && (
        <div className="history-tools">
          <input
            id="search"
            aria-label={tr('Поиск по названиям')}
            placeholder={tr('Поиск по названию')}
            type="search"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          {bookmark}
        </div>
      )}
      {!chats.length && (
        <button
          className="minor"
          id="importTree"
          aria-haspopup="dialog"
          disabled={tree.busy}
          onClick={() => setTransfer('')}
        >
          {tr('Импортировать дерево')}
        </button>
      )}
      {transfer !== undefined && (
        <TreeTransfer threads={threads} id={transfer} close={() => setTransfer(undefined)} imported={clear} />
      )}
      <LibraryFilter filter={library} />
      <ProjectList
        {...{ projects, fresh, query, clear, scope, choose }}
        chats={library.visible}
        filter={library.selected.length ? library.signature : undefined}
        branch={branch}
        active={id}
        busy={tree.busy}
        manage={tree.actions.project}
        move={(chat, id) => threads.changeProject({ action: 'move', id, chat })}
        render={(summary, date, project) => (
          <Tree
            key={summary.id}
            transfer={setTransfer}
            summary={summary}
            date={date}
            project={project}
            choose={choose}
            canDrag={projects.length > 0 && !tree.busy}
            active={summary.id === id ? branch : undefined}
            {...tree}
          />
        )}
      />
      <footer title={tr('В контексте до 12 последних пар сообщений')}>
        <div className="brand">
          <span className="kepos-mark" aria-hidden />
          <span className="wordmark">Kepos</span>
        </div>
        {lock ? (
          <button id="remoteLock" onClick={lock}>
            {ekzaTransport() ? tr('К моим компьютерам') : tr('Заблокировать вкладку')}
          </button>
        ) : (
          invite && (
            <button id="invite" className={guest ? 'active' : ''} aria-haspopup="dialog" onClick={invite}>
              {guest ? tr('Гостевой чат активен') : tr('Гостевой доступ')}
            </button>
          )
        )}
        <p className="history-location">
          {lock
            ? ekzaTransport()
              ? tr('Личный GPU · Ekza')
              : viaCloudflare()
                ? tr('Домашний Mac · Cloudflare Access')
                : tr('Домашний Mac · Tailscale')
            : nativeHost
              ? tr('На этом компьютере') + ' · Rust'
              : invite
                ? tr('На этом компьютере')
                : persistent
                  ? tr('В этом браузере')
                  : tr('До перезагрузки вкладки')}
        </p>
      </footer>
    </aside>
  )
})
