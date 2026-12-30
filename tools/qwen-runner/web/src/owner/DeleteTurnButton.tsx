import { tr } from '../i18n'

export function DeleteTurnButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      className="minor delete-turn"
      aria-label={tr('Удалить вопрос и ответ')}
      title={tr('Удалить вопрос и ответ')}
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={onClick}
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
        aria-hidden
      >
        <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
      </svg>
    </button>
  )
}
