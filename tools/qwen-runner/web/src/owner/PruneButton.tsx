import { nativeHost } from '../api/native'
import { tr } from '../i18n'
import type { Actions } from './Editor'
import type { Target } from '../api/owner'

type Props = Target & {
  prune: Actions['prune']
  disabled: boolean
  after?: (parent: Target) => void
}

export function PruneButton({ id, branch, prune, disabled, after }: Props) {
  if (!branch || branch === 'root') return null
  if (nativeHost) return null
  const label = tr('Срезать ветку')
  return (
    <button
      type="button"
      className="prune"
      aria-label={label}
      title={disabled ? tr('Дождитесь завершения работы модели') : label}
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={() => prune({ id, branch }, after)}
    >
      <svg
        aria-hidden="true"
        width="17"
        height="17"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      >
        <circle cx="6" cy="6" r="3.2" />
        <circle cx="6" cy="18" r="3.2" />
        <path d="M8.3 8.3 21 21M8.3 15.7 21 3" />
      </svg>
      <span>{label}</span>
    </button>
  )
}
