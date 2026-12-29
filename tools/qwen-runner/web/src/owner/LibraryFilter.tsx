import { tr, useLanguage, uiText, locale } from '../i18n'
import { useEffect, useMemo, useState } from 'react'
import { reflectionStatus } from './ChatReflection'
import type { Summary } from '../api/owner'
import { directions, fold, type Option } from './directions'
import './library-filter.css'

const groups = [
  ['categories', 'Категории'],
  ['types', 'Типы задач'],
  ['tags', 'Теги'],
] as const

function library(chats: Summary[]) {
  const options = new Map<string, Option>()
  const sections = groups.map(([field, title]) => {
    const items: Option[] = []
    for (const chat of chats) {
      for (const label of chat.labels?.[field] ?? []) {
        const key = field + '/' + fold(label)
        let item = options.get(key)
        if (!item) {
          item = { key, label, matches: new Set() }
          options.set(key, item)
          items.push(item)
        }
        item.matches.add(chat)
      }
    }
    items.sort((a, b) => b.matches.size - a.matches.size || a.label.localeCompare(b.label, locale()))
    return { title: uiText(title), items }
  })
  const axes = directions(chats)
  for (const axis of axes) for (const item of axis.items) options.set(item.key, item)
  const insights = new Set(chats.filter((c) => c.insights))
  if (insights.size)
    options.set('insights', { key: 'insights', label: tr('★ С инсайтами'), matches: insights })
  const pending = new Set(chats.filter((c) => !c.topicSizes?.length))
  if (pending.size && pending.size < chats.length)
    options.set('pending', { key: 'pending', label: tr('Без рефлексии'), matches: pending })
  const updates = new Set(chats.filter((c) => reflectionStatus(c).partial))
  if (updates.size)
    options.set('updates', { key: 'updates', label: tr('Есть новые вопросы'), matches: updates })
  return { options, sections, axes }
}

// One activity, one area, and an optional reflection label or status.
// Switching to a narrower subject replaces its parent in the same slot.
function slot(key: string) {
  if (key === 'insights') return 'insights'
  return key.startsWith('goal/') ? 'goal' : key.startsWith('area/') ? 'area' : 'label'
}
export function counts(item: Option, selected: Option[], scope?: Set<Summary>) {
  const others = selected.filter((active) => slot(active.key) !== slot(item.key))
  let trees = 0,
    questions = 0
  for (const chat of item.matches) {
    if (scope && !scope.has(chat)) continue
    if (!others.every((active) => active.matches.has(chat))) continue
    trees++
    questions += chat.questions
  }
  return { trees, questions }
}

export function useLibraryFilter(chats: Summary[]) {
  const [keys, setKeys] = useState<string[]>([])
  const lang = useLanguage()
  const { options, sections, axes } = useMemo(() => library(chats), [chats, lang])
  const selected = useMemo(
    () => keys.flatMap((key) => options.get(key) ?? []).filter((item) => item.matches.size),
    [keys, options],
  )
  useEffect(() => {
    if (keys.length !== selected.length) setKeys(selected.map((item) => item.key))
  }, [keys, selected])
  function choose(key: string) {
    setKeys((old) => (!key ? [] : [...old.filter((k) => slot(k) !== slot(key)), key]))
  }
  function remove(key: string) {
    setKeys((old) => old.filter((k) => k !== key))
  }
  const visible = useMemo(
    () => (selected.length ? chats.filter((c) => selected.every((item) => item.matches.has(c))) : chats),
    [selected, chats],
  )
  return {
    sections,
    axes,
    selected,
    signature: JSON.stringify(keys),
    insights: options.get('insights'),
    pending: options.get('pending'),
    updates: options.get('updates'),
    visible,
    choose,
    remove,
    total: chats.length,
  }
}

export type Library = ReturnType<typeof useLibraryFilter>

export function LibraryFilter({
  filter,
  garden = false,
  onChange,
}: {
  filter: Library
  garden?: boolean
  onChange?: () => void
}) {
  const { sections, axes, selected, pending, updates, choose } = filter
  if (!filter.total) return null
  function option(item: Option) {
    const { key, label, parent } = item
    const trees = selected.length ? counts(item, selected).trees : item.matches.size
    return (
      <option key={key} value={key} disabled={!trees}>
        {parent ? '↳ ' : ''}
        {label} · {trees}
      </option>
    )
  }
  function select(key: string) {
    onChange?.()
    if (key === 'remove' && active) filter.remove(active.key)
    else choose(key)
  }
  const quick = sections[0].items.length
    ? sections[0].items
    : axes[0].items.filter((item) => item.matches.size)
  const active = selected.at(-1)
  return (
    <div className="library-filter">
      <div>
        <select
          aria-label={garden ? tr('Категории в саду') : tr('Категории в истории')}
          value={active?.key ?? ''}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">{tr('Все категории и теги')}</option>
          {selected.length > 1 && active && (
            <option value="remove">
              {tr('Убрать «')}
              {active.label}»
            </option>
          )}
          {filter.insights && option(filter.insights)}
          {pending && option(pending)}
          {updates && option(updates)}
          {[...axes, ...sections].map(
            ({ title, items }) =>
              items.length > 0 && (
                <optgroup key={title} label={title}>
                  {items.map(option)}
                </optgroup>
              ),
          )}
        </select>
        {active && (
          <button aria-label={tr('Сбросить фильтр')} title={tr('Сбросить фильтр')} onClick={() => select('')}>
            ×
          </button>
        )}
      </div>
      {selected.length > 1 && (
        <div className="quick-categories">
          {selected.slice(0, -1).map((item) => (
            <button
              key={item.key}
              title={item.label}
              aria-label={tr('Убрать фильтр «') + item.label + '»'}
              onClick={() => {
                onChange?.()
                filter.remove(item.key)
              }}
            >
              {item.label} ×
            </button>
          ))}
        </div>
      )}
      {!garden && !active && quick.length > 0 && (
        <div className="quick-categories">
          {quick.slice(0, 2).map(({ key, label, matches }) => (
            <button key={key} title={label} onClick={() => select(key)}>
              {label} · {matches.size}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
