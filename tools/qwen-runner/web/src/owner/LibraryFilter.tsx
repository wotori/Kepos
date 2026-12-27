import { useEffect, useMemo, useState } from 'react'
import type { Summary } from '../api/owner'
import './library-filter.css'

const groups = [
  ['categories', 'Категории'],
  ['types', 'Типы задач'],
  ['tags', 'Теги'],
] as const
type Option = { key: string; label: string; matches: Set<Summary> }

function library(chats: Summary[]) {
  const options = new Map<string, Option>()
  const sections = groups.map(([field, title]) => {
    const items: Option[] = []
    for (const chat of chats) {
      for (const label of chat.labels?.[field] ?? []) {
        const key = field + '/' + label.normalize('NFC').toLowerCase().replaceAll('ё', 'е')
        let item = options.get(key)
        if (!item) {
          item = { key, label, matches: new Set() }
          options.set(key, item)
          items.push(item)
        }
        // Repeated in several topics? Count the conversation once.
        item.matches.add(chat)
      }
    }
    items.sort((a, b) => b.matches.size - a.matches.size || a.label.localeCompare(b.label, 'ru'))
    return { title, items }
  })
  const pending = new Set(chats.filter((c) => !c.topicSizes?.length))
  if (pending.size && pending.size < chats.length)
    options.set('pending', { key: 'pending', label: 'Без рефлексии', matches: pending })
  const updates = new Set(
    chats.filter((c) => c.topicSizes?.length && c.topicSizes.reduce((n, size) => n + size, 0) < c.questions),
  )
  if (updates.size) options.set('updates', { key: 'updates', label: 'Есть новые вопросы', matches: updates })
  return { options, sections }
}

export function useLibraryFilter(chats: Summary[]) {
  const [key, choose] = useState('')
  const { options, sections } = useMemo(() => library(chats), [chats])
  const active = options.get(key)
  useEffect(() => {
    if (key && !active) choose('')
  }, [key, active])
  const visible = useMemo(
    () => (active ? chats.filter((c) => active.matches.has(c)) : chats),
    [chats, active],
  )
  return {
    sections,
    active,
    pending: options.get('pending'),
    updates: options.get('updates'),
    visible,
    choose,
  }
}

export type Library = ReturnType<typeof useLibraryFilter>

function option({ key, label, matches }: Option) {
  return (
    <option key={key} value={key}>
      {label} · {matches.size}
    </option>
  )
}

export function LibraryFilter({
  filter,
  garden = false,
  onChange,
}: {
  filter: Library
  garden?: boolean
  onChange?: () => void
}) {
  const { sections, active, pending, updates, choose } = filter
  if (!sections.some((section) => section.items.length)) return null
  function select(key: string) {
    onChange?.()
    choose(key)
  }
  return (
    <div className="library-filter">
      <div>
        <select
          aria-label={garden ? 'Категории в саду' : 'Категории в истории'}
          value={active?.key ?? ''}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">Все категории и теги</option>
          {pending && option(pending)}
          {updates && option(updates)}
          {sections.map(
            ({ title, items }) =>
              items.length > 0 && (
                <optgroup key={title} label={title}>
                  {items.map(option)}
                </optgroup>
              ),
          )}
        </select>
        {active && (
          <button aria-label="Сбросить фильтр" title="Сбросить фильтр" onClick={() => select('')}>
            ×
          </button>
        )}
      </div>
      {!garden && !active && sections[0].items.length > 0 && (
        <div className="quick-categories">
          {sections[0].items.slice(0, 2).map(({ key, label, matches }) => (
            <button key={key} title={label} onClick={() => select(key)}>
              {label} · {matches.size}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
