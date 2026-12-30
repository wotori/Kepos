import { tr, uiText } from '../i18n'
import type { Execution } from '../api/owner'
import './execution.css'

// Only completed actions have a symbol on the map. A mode preference alone
// says nothing about whether a tool ran successfully.
export function completedAction(execution?: Execution) {
  if (execution?.mode === 'agent' && execution.outcome === 'completed' && execution.operation !== 'answer')
    return execution.operation
}

export const boltPath = 'M1.3 -7.5 -5 .9 -.4 .9 -1.3 7.5 5 -.9 .4 -.9Z'

export function ActionGlyph({ label }: { label?: string }) {
  return (
    <svg
      className="action-glyph"
      viewBox="-8 -8 16 16"
      width="14"
      height="14"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={!label}
    >
      <path d={boltPath} />
    </svg>
  )
}

const operations = {
  create: 'Файл создан',
  files: 'Файлы сохранены',
  edit: 'Файл обновлён',
  run: 'Проверка запуска',
  list: 'Список файлов',
  inspect: 'Обзор проекта',
  read_file: 'Файл прочитан',
  site: 'Поиск по сайту',
}
const checks = {
  passed: 'Запуск проверен',
  failed: 'Ошибка запуска',
  skipped: 'Без запуска',
  unavailable: 'Запуск недоступен',
}

function outcome(execution?: Execution) {
  if (!execution || execution.mode === 'chat') return
  if (execution.outcome === 'needs_input') return tr('Нужно уточнение')
  const { operation, check } = execution
  if (operation === 'answer') return
  if (execution.outcome === 'failed')
    return check === 'failed' || check === 'unavailable' ? uiText(checks[check]) : tr('Не выполнено')
  if (operation === 'run' && check) return uiText(checks[check])
  return [operation && uiText(operations[operation]), check && uiText(checks[check])]
    .filter(Boolean)
    .join(' · ')
}

export function ExecutionBadge({
  execution,
  mode = execution?.mode,
}: {
  execution?: Execution
  mode?: Execution['mode']
}) {
  if (!mode) return null
  const name = mode === 'chat' ? tr('Чат') : tr('Агент')
  const result = outcome(execution)
  return (
    <span
      className="execution-badge"
      data-mode={mode}
      data-outcome={execution?.outcome}
      title={result ? name + ' · ' + result : name}
    >
      {completedAction(execution) && <ActionGlyph />}
      {name}
      {result && <span className="execution-result"> · {result}</span>}
    </span>
  )
}
