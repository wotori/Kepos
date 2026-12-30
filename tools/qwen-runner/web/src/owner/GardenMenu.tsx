import { useLayoutEffect, useRef } from 'react'
import { tr } from '../i18n'
import type { Summary } from '../api/owner'

export type MenuAnchor = {
  chat: Summary
  branch: string
  trigger: HTMLElement | SVGElement
  x: number
  y: number
}

type Props = {
  anchor: MenuAnchor
  busy: boolean
  close: () => void
  preview: () => void
  open?: () => void
  archive?: () => void
  prune?: () => void
  remove: () => void
}

export function GardenMenu({ anchor, busy, close, preview, open, archive, prune, remove }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const { chat, branch, trigger, x, y } = anchor
  const selected = chat.branches.find((item) => item.id === branch)
  useLayoutEffect(() => {
    const node = ref.current!
    const bounds = node.closest('dialog')!.getBoundingClientRect()
    node.style.left = Math.max(bounds.left + 8, Math.min(x, bounds.right - node.offsetWidth - 8)) + 'px'
    node.style.top = Math.max(bounds.top + 8, Math.min(y, bounds.bottom - node.offsetHeight - 8)) + 'px'
    node.querySelector('button')!.focus({ preventScroll: true })
    const listeners = new AbortController()
    const outside = (e: Event) => {
      if (!node.contains(e.target as Node)) close()
    }
    for (const event of ['pointerdown', 'focusin', 'scroll']) {
      document.addEventListener(event, outside, { capture: true, signal: listeners.signal })
    }
    window.addEventListener('resize', close, { signal: listeners.signal })
    return () => listeners.abort()
  }, [anchor, close, x, y])
  function run(action?: () => void) {
    close()
    trigger.focus({ preventScroll: true })
    action?.()
  }
  return (
    <div
      className="garden-menu"
      role="menu"
      ref={ref}
      aria-label={chat.label}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
        const i = items.indexOf(document.activeElement as HTMLButtonElement)
        if (e.key === 'Escape') run()
        else if (e.key === 'ArrowDown') items[(i + 1) % items.length].focus()
        else if (e.key === 'ArrowUp') items[(i + items.length - 1) % items.length].focus()
        else if (e.key === 'Home') items[0].focus()
        else if (e.key === 'End') items.at(-1)?.focus()
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <header>
        <strong>{chat.label}</strong>
        <small>
          {tr('Вопросов')} {chat.questions} {tr('· Ответвлений')} {chat.branches.length}
        </small>
      </header>
      <button role="menuitem" onClick={() => run(preview)}>
        {tr('Предпросмотр беседы')}
      </button>
      {open && (
        <button role="menuitem" onClick={() => run(open)}>
          {selected ? tr('Открыть ветку') : tr('Открыть беседу')} ↗
        </button>
      )}
      {archive && (
        <button role="menuitem" disabled={busy} onClick={() => run(archive)}>
          {chat.archived ? tr('Вернуть в сад') : tr('В архив')}
        </button>
      )}
      <hr />
      {selected && prune && (
        <button role="menuitem" disabled={busy} onClick={() => run(prune)}>
          {tr('Срезать ветку')}… <small>{selected.title}</small>
        </button>
      )}
      <button role="menuitem" className="garden-delete" disabled={busy} onClick={() => run(remove)}>
        {tr('Удалить всё дерево')}…
      </button>
    </div>
  )
}
