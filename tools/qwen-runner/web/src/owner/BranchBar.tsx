import { tr } from '../i18n'
import { Compare } from './CompareAnswers'
import { PruneButton } from './PruneButton'
import type { Actions } from './Editor'
import { useLayoutEffect, useMemo, useRef, Fragment, type ReactNode } from 'react'
import type { Branch, Conversation, Target, OwnerApi } from '../api/owner'
import { byParent } from '../state/tree'

type Props = {
  api: OwnerApi
  prune: Actions['prune']
  chat: Conversation
  activity: string[]
  open: (target: Target) => void
}

// History and breadcrumbs use the same hierarchy. Graph edges and model
// context still use the branch that actually contains the quoted turn.
export function navigationTree(branches: Branch[]) {
  const rows = branches.map((b) => (b.folder ? { ...b, parent: b.folder } : b))
  return { children: byParent(rows), byId: new Map(rows.map((b) => [b.id, b])) }
}

export function BranchBar({ api, chat, activity, open, prune }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const { children, byId } = useMemo(() => navigationTree(chat.branches), [chat.branches])
  useLayoutEffect(() => {
    const host = list.current
    if (!host) return
    const active = host.querySelector<HTMLElement>('[aria-pressed=true]')
    const center = () => {
      host.scrollLeft = active ? active.offsetLeft - (host.clientWidth - active.offsetWidth) / 2 : 0
    }
    center()
    if (!active) return
    const observer = new ResizeObserver(center)
    observer.observe(host)
    observer.observe(active)
    return () => observer.disconnect()
  }, [chat.branch, chat.id])
  if (!chat.branches.length) return null

  const path: Branch[] = []
  let current = byId.get(chat.branch)
  while (current && path.length < byId.size) {
    path.push(current)
    current = byId.get(current.parent)
  }
  function status(branch: string) {
    const index = activity.indexOf(branch)
    return index === 0 ? tr('Отвечает') : index > 0 ? tr('В очереди') : ''
  }
  function go(branch: string) {
    if (branch !== chat.branch) open({ id: chat.id, branch })
  }
  function item(branch: string, title: string, prefix?: string) {
    const state = status(branch)
    return (
      <button
        key={branch}
        type="button"
        title={state ? title + ' · ' + state : title}
        aria-pressed={branch === chat.branch}
        onClick={() => go(branch)}
      >
        {prefix && <span aria-hidden>{prefix}</span>}
        <span>{title}</span>
        {state && <small>{state}</small>}
      </button>
    )
  }
  function options(parent: string, depth: number): ReactNode {
    return children.get(parent)?.map((b) => (
      <Fragment key={b.id}>
        <option value={b.id} disabled={b.id === chat.branch}>
          {'\u00a0\u00a0'.repeat(Math.min(depth, 8)) + (depth ? '↳ ' : '') + b.title}
          {status(b.id) && ' · ' + status(b.id)}
        </option>
        {options(b.id, depth + 1)}
      </Fragment>
    ))
  }
  return (
    <nav className="branch-bar" aria-label={tr('Ветки беседы')}>
      {item('root', tr('Основная беседа'))}
      <div ref={list}>
        {[...path.reverse(), ...(children.get(chat.branch) ?? [])].map((b) => {
          const fork = b.variant && chat.branches.find((f) => f.id === b.id)
          return (
            <Fragment key={b.id}>
              {item(b.id, b.title, b.parent === chat.branch ? '↳' : '/')}
              {fork && (fork.id === chat.branch || fork.parent === chat.branch) && (
                <Compare chat={chat} api={api} fork={fork} />
              )}
            </Fragment>
          )
        })}
      </div>
      {chat.branches.length > 1 && (
        <select aria-label={tr('Все ветки')} value="" onChange={(event) => go(event.target.value)}>
          <option disabled value="">
            {tr('Ветки')}
          </option>
          {options('root', 0)}
        </select>
      )}
      {chat.branch !== 'root' && (
        <span>
          <PruneButton id={chat.id} branch={chat.branch} prune={prune} disabled={!!activity.length} />
        </span>
      )}
    </nav>
  )
}
