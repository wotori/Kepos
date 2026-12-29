import { actionIntent } from '../../../kepos/action-intent.mjs'
import type { Selection } from '../api/owner'
import './mode-picker.css'

type Props = {
  mode: Selection['mode']
  change: (mode: Selection['mode']) => void
  draft: string
  file?: string
  computer?: string
  conditionalRepair?: boolean
  detach?: () => void
}

const label = 'Режим следующего сообщения'

export function ModePicker({ mode, change, draft, file, computer, detach, conditionalRepair }: Props) {
  // Preview only. A path is never submitted as authority based on this hint.
  const intent = mode === 'agent' ? actionIntent(draft) : undefined
  const target = intent?.explicit ? intent.name : intent?.operation === 'create' ? undefined : file
  const destination = computer && target?.includes('/') ? 'Укажите имя без пути' : target || 'Папка ветки'
  const scope = computer
    ? computer + ' · ' + destination
    : intent?.condition === 'on_failure'
      ? conditionalRepair
        ? 'При сбое · ' + (target || 'Выберите файл')
        : 'Условная правка недоступна'
      : destination
  return (
    <div className="turn-picker" data-mode={mode}>
      <div className="turn-modes" role="group" aria-label={label}>
        <button
          type="button"
          aria-pressed={mode === 'chat'}
          title="Ответ без файловых действий"
          onClick={() => change('chat')}
        >
          Чат
        </button>
        <button
          type="button"
          aria-pressed={mode === 'agent'}
          title="Создать, изменить или проверить файл"
          onClick={() => change('agent')}
        >
          Агент
        </button>
      </div>
      <select
        aria-label={label}
        value={mode}
        onChange={(e) => change(e.currentTarget.value === 'agent' ? 'agent' : 'chat')}
      >
        <option value="chat">Чат</option>
        <option value="agent">Агент</option>
      </select>
      {mode === 'agent' && (
        <span className="turn-scope" title={scope}>
          <span dir="auto">{scope}</span>
          {file && detach && (!target || target === file) && (
            <button type="button" aria-label="Отключить файл" onClick={detach}>
              ×
            </button>
          )}
        </span>
      )}
    </div>
  )
}
