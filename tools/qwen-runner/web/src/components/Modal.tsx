import { tr } from '../i18n'
import { useLayoutEffect, useRef, type ReactNode } from 'react'

type Props = { id: string; title: string; close: () => void; children: ReactNode; tools?: ReactNode }
export function Modal({ id, title, close, children, tools }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-focus]')?.focus()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      id={id}
      ref={ref}
      aria-labelledby={id + 'Title'}
      onCancel={(event) => {
        event.preventDefault()
        // A nested editor can be portaled from another dialog.
        event.stopPropagation()
        close()
      }}
    >
      <div className="row">
        <h2 id={id + 'Title'}>{title}</h2>
        {tools}
        <button className="close icon" aria-label={tr('Закрыть')} onClick={close}>
          ✕
        </button>
      </div>
      {children}
    </dialog>
  )
}
