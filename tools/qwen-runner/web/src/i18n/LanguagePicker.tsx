import { setLanguage, tr, useLanguage } from './index'

export function LanguagePicker({ compact = false }: { compact?: boolean }) {
  const current = useLanguage()
  const label = tr('Язык интерфейса')
  return (
    <label className={compact ? 'language-picker compact' : 'language-picker'}>
      {compact ? (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <ellipse cx="12" cy="12" rx="4" ry="9" />
          <path d="M3 12h18" />
        </svg>
      ) : (
        label
      )}
      <select
        aria-label={label}
        value={current}
        onChange={(e) => setLanguage(e.currentTarget.value === 'zh-CN' ? 'zh-CN' : 'ru')}
      >
        <option value="ru" lang="ru">
          Русский
        </option>
        <option value="zh-CN" lang="zh-CN">
          简体中文
        </option>
      </select>
    </label>
  )
}
