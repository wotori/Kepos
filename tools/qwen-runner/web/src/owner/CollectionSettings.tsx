import { useRef, useState } from 'react'
import { tr } from '../i18n'
import { validTopic } from './dialogueScene'

const subjects = ['Философия', 'Музыка', 'История', 'Поэзия', 'Культура', 'Математика'] as const

export function CollectionSettings({
  active,
  apply,
}: {
  active?: string[]
  apply: (topics?: string[]) => void
}) {
  const panel = useRef<HTMLDetailsElement>(null)
  const [topics, set] = useState<string[]>(active ?? [...subjects])
  const [draft, write] = useState('')
  const extra = draft
    .split(/[,，]/u)
    .map((t) => t.trim().replace(/\s+/gu, ' '))
    .filter(Boolean)
  const selected = [...new Map([...topics, ...extra].map((s) => [s.toLowerCase(), s])).values()]
  const valid =
    selected.length > 0 &&
    selected.length <= 8 &&
    selected.every((s) => validTopic(s) && s.toLowerCase() !== 'за горизонтом')
  function choose(list?: string[]) {
    panel.current!.open = false
    if (list) set(list)
    write('')
    apply(list)
  }
  return (
    <details className="art-mix" ref={panel}>
      <summary>
        {active ? tr('● Живая коллекция') + ' · ' + active.length : tr('＋ Пополнять коллекцию')}
      </summary>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (valid) choose(selected)
        }}
      >
        <p>
          {tr(
            'В каждом круге — библиотека, новая карточка по выбранной теме и неожиданное открытие. Показанные новинки сохраняются на выбранном компьютере.',
          )}
        </p>
        <div>
          {[...new Set([...subjects, ...topics])].map((name) => (
            <button
              type="button"
              key={name}
              aria-pressed={topics.includes(name)}
              onClick={() =>
                set(topics.includes(name) ? topics.filter((t) => t !== name) : [...topics, name])
              }
            >
              {subjects.find((t) => t === name) ? tr(name as (typeof subjects)[number]) : name}
            </button>
          ))}
        </div>
        <div>
          <input
            aria-label={tr('Добавить тему')}
            placeholder={tr('Темы через запятую')}
            maxLength={648}
            value={draft}
            onChange={(e) => write(e.target.value)}
          />
          <button
            type="button"
            disabled={!topics.length && !draft}
            onClick={() => {
              set([])
              write('')
            }}
          >
            {tr('Снять выбор')}
          </button>
        </div>
        {selected.length > 0 && !valid && (
          <p role="alert">{tr('До 8 тем по 80 символов. «За горизонтом» добавляется автоматически.')}</p>
        )}
        <div>
          <span>
            {tr('Темы')} · {selected.length}/8
          </span>
          {active && (
            <button type="button" onClick={() => choose()}>
              {tr('Без генерации')}
            </button>
          )}
          <button type="submit" disabled={!valid}>
            {tr('Начать')}
          </button>
        </div>
      </form>
    </details>
  )
}
