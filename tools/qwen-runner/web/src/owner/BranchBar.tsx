import { useLayoutEffect, useRef } from 'react'
import type { Conversation, Target } from '../api/owner'

type Props = { chat: Conversation; activity: string[]; open: (target: Target) => void }

export function BranchBar({ chat, activity, open }: Props) {
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const host = list.current
    const active = host?.querySelector<HTMLElement>('[aria-pressed=true]')
    if (host && active) host.scrollLeft = active.offsetLeft - (host.clientWidth - active.offsetWidth) / 2
  }, [chat.branch, chat.id])
  if (!chat.branches.length) return null
  function item(branch: string, title: string) {
    const position = activity.indexOf(branch)
    const state = position === 0 ? 'Отвечает' : position > 0 ? 'В очереди' : ''
    return (
      <button
        key={branch}
        type="button"
        title={state ? title + ' · ' + state : title}
        aria-pressed={branch === chat.branch}
        onClick={() => {
          if (branch !== chat.branch) open({ id: chat.id, branch })
        }}
      >
        {branch !== 'root' && <span aria-hidden>↳</span>}
        <span>{title}</span>
        {state && <small>{state}</small>}
      </button>
    )
  }
  return (
    <nav className="branch-bar" aria-label="Ветки беседы">
      {item('root', 'Основная беседа')}
      <div ref={list}>{chat.branches.map((b) => item(b.id, b.title))}</div>
    </nav>
  )
}
