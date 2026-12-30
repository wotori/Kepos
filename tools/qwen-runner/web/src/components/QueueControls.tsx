import { useState } from 'react'
import { tr } from '../i18n'
import './queue-controls.css'

type Controls = {
  index: number
  disabled?: boolean
  up?: () => void
  down?: () => void
  edit: () => void
  discard?: () => void
}

export function QueueControls({ index, disabled, up, down, edit, discard }: Controls) {
  function icon(label: string, title: string, path: string, action?: () => void) {
    return (
      <button
        type="button"
        className="minor"
        aria-label={label}
        title={title}
        disabled={disabled || !action}
        onClick={action}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d={path} />
        </svg>
      </button>
    )
  }
  const position = ' ' + (index + 1)
  return (
    <div className="queue-controls">
      {icon(tr('Переместить выше') + position, tr('Переместить выше'), 'M6 14l6-6 6 6', up)}
      {icon(tr('Переместить ниже') + position, tr('Переместить ниже'), 'M6 10l6 6 6-6', down)}
      {icon(
        tr('Изменить вопрос') + position,
        tr('Изменить вопрос'),
        'M4 20l5-1L21 7l-4-4L5 15zM14 6l4 4',
        edit,
      )}
      {icon(
        tr('Убрать вопрос') + position + ' ' + tr('из очереди'),
        discard ? tr('Убрать из очереди') : tr('Сначала уберите зависимые задачи.'),
        'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
        discard,
      )}
    </div>
  )
}

type Editor = {
  value: string
  change: (value: string) => void
  save: () => string | void
  cancel: () => void
  disabled?: boolean
}
export function QueueEditor({ value, change, save, cancel, disabled }: Editor) {
  const [error, warn] = useState('')
  const valid = !disabled && !!value.trim() && value.length <= 8000
  function commit() {
    if (valid) warn(save() || '')
  }
  return (
    <div className="queue-editor">
      <textarea
        autoFocus
        aria-label={tr('Вопрос в очереди')}
        readOnly={disabled}
        value={value}
        onChange={(event) => {
          warn('')
          change(event.target.value)
        }}
        maxLength={8000}
        rows={3}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Escape' || (event.key === 'Enter' && (event.metaKey || event.ctrlKey))) {
            event.preventDefault()
            event.stopPropagation()
            if (event.key === 'Escape') cancel()
            else commit()
          }
        }}
      />
      {error && <small role="alert">{error}</small>}
      <footer>
        <button type="button" className="minor" onClick={cancel}>
          {tr('Отмена')}
        </button>
        <button type="button" className="primary" disabled={!valid} onClick={commit}>
          {tr('Сохранить')}
        </button>
      </footer>
    </div>
  )
}
