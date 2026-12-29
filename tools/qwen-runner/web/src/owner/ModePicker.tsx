import { tr } from '../i18n'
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
  projectReview?: boolean
  reviewOnly?: boolean
  outputCheck?: boolean
  detach?: () => void
}

const label = 'Режим следующего сообщения'

export function ModePicker({
  mode,
  change,
  draft,
  file,
  computer,
  detach,
  conditionalRepair,
  projectReview,
  reviewOnly,
  outputCheck,
}: Props) {
  // Preview only. A path is never submitted as authority based on this hint.
  const intent = mode === 'agent' ? actionIntent(draft) : undefined
  const target = intent?.explicit ? intent.name : intent?.operation === 'create' ? undefined : file
  const destination =
    computer && target?.includes('/') ? tr('Укажите имя без пути') : target || tr('Папка ветки')
  const scope =
    reviewOnly || (projectReview && !intent && /проект|репозитор|репу|папку|project|repo/iu.test(draft))
      ? tr('Обзор проекта · только чтение')
      : intent && 'expected' in intent && intent.expected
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
    <div className="turn-picker" data-mode={mode}>
      <div className="turn-modes" role="group" aria-label={tr(label)}>
        <button
          type="button"
          aria-pressed={mode === 'chat'}
          title={tr('Ответ без файловых действий')}
          onClick={() => change('chat')}
        >
          {tr('Чат')}
        </button>
        <button
          type="button"
          aria-pressed={mode === 'agent'}
          title={reviewOnly ? tr('Изучи проект ~/git/my-app') : tr('Создать, изменить или проверить файл')}
          onClick={() => change('agent')}
        >
          {tr('Агент')}
        </button>
      </div>
      <select
        aria-label={tr(label)}
        value={mode}
        onChange={(e) => change(e.currentTarget.value === 'agent' ? 'agent' : 'chat')}
      >
        <option value="chat">{tr('Чат')}</option>
        <option value="agent">{tr('Агент')}</option>
      </select>
      {mode === 'agent' && (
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
