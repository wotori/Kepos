import { tr } from '../i18n'
import { actionIntent } from '../../../client/action-intent.mjs'
import type { Selection } from '../api/owner'
import './mode-picker.css'

type Props = {
  assistant?: { active: boolean; enable: () => void }
  chatOnly?: boolean
  mode: Selection['mode']
  change: (mode: Selection['mode']) => void
  draft: string
  file?: string
  computer?: string
  conditionalRepair?: boolean
  showFileHints?: boolean
  outputCheck?: boolean
  detach?: () => void
}

const label = 'Режим следующего сообщения'

export function ModePicker({
  mode,
  assistant,
  chatOnly,
  change,
  draft,
  file,
  computer,
  detach,
  conditionalRepair,
  showFileHints,
  outputCheck,
}: Props) {
  // Preview only. A path is never submitted as authority based on this hint.
  const intent = mode === 'agent' && showFileHints ? actionIntent(draft) : undefined
  const target = intent?.explicit ? intent.name : intent?.operation === 'create' ? undefined : file
  const destination =
    computer && target?.includes('/') ? tr('Укажите имя без пути') : target || tr('Папка ветки')
  const scope =
    intent && 'expected' in intent && intent.expected
      ? outputCheck
        ? tr('Сверка вывода ·') + ' ' + destination
        : tr('Сверка вывода недоступна')
      : computer
        ? computer + ' · ' + destination
        : intent?.condition === 'on_failure'
          ? conditionalRepair
            ? tr('При сбое ·') + ' ' + (target || tr('Выберите файл'))
            : tr('Условная правка недоступна')
          : destination
  return (
    <div className="turn-picker" data-mode={assistant?.active ? 'assistant' : mode}>
      <div className="turn-modes" role="group" aria-label={tr(label)}>
        <button
          type="button"
          aria-pressed={mode === 'chat' && !assistant?.active}
          title={tr('Ответ без файловых действий')}
          onClick={() => change('chat')}
        >
          {tr('Чат')}
        </button>
        {assistant && (
          <button
            type="button"
            aria-pressed={assistant.active}
            title={tr('Использовать подтверждённые записи и предлагать новые')}
            onClick={assistant.enable}
          >
            {tr('Мой ассистент')}
          </button>
        )}
        {!chatOnly && (
          <button
            type="button"
            aria-pressed={mode === 'agent'}
            title={tr('Ответить или использовать доступные инструменты')}
            onClick={() => change('agent')}
          >
            {tr('Агент')}
          </button>
        )}
      </div>
      <select
        aria-label={tr(label)}
        value={assistant?.active ? 'assistant' : mode}
        onChange={(e) =>
          e.currentTarget.value === 'assistant'
            ? assistant?.enable()
            : change(e.currentTarget.value === 'agent' ? 'agent' : 'chat')
        }
      >
        <option value="chat">{tr('Чат')}</option>
        {assistant && <option value="assistant">{tr('Мой ассистент')}</option>}
        {!chatOnly && <option value="agent">{tr('Агент')}</option>}
      </select>
      {mode === 'agent' && (intent || file || computer) && (
        <span className="turn-scope" title={scope}>
          <span dir="auto">{scope}</span>
          {file && detach && (!target || target === file) && (
            <button type="button" aria-label={tr('Отключить файл')} onClick={detach}>
              ×
            </button>
          )}
        </span>
      )}
    </div>
  )
}
