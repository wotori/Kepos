import { tr, uiText } from '../i18n'
import type { Summary } from '../api/owner'
import { purposes, subjects } from '../../../client/directions.mjs'

export const fold = (label: string) => label.normalize('NFC').toLowerCase().replaceAll('ё', 'е')
export type Option = { key: string; label: string; matches: Set<Summary>; parent?: string }

// Stable Russian category ids are shared with the host. Translate built-ins
// for display only. User-defined areas and filter identities stay unchanged.
const builtIn = new Set([...purposes, ...subjects.map(({ name }) => name), 'Без области'])
export const directionLabel = (label: string) => (builtIn.has(label) ? uiText(label) : label)

export function assigned(chat: Summary) {
  const { goals = [], areas = [], manual } = chat.directions ?? {}
  return {
    goals: !manual && chat.project && !goals.includes('Проекты') ? [...goals, 'Проекты'] : goals,
    areas,
  }
}

export function directions(chats: Summary[]) {
  const goals = new Map<string, Option>(),
    areas = new Map<string, Option>()
  const parents = new Map(subjects.map((item) => [item.name, item.parent]))
  function register(group: 'goal' | 'area', label: string) {
    const key = group + '/' + fold(label)
    const table = group === 'goal' ? goals : areas
    let item = table.get(key)
    if (!item) {
      item = { key, label, matches: new Set(), parent: parents.get(label) }
      table.set(key, item)
    }
    return item
  }
  for (const name of purposes) register('goal', name)
  for (const { name } of subjects) register('area', name)
  for (const chat of chats) {
    const { goals, areas } = assigned(chat)
    for (const name of goals) register('goal', name).matches.add(chat)
    for (const name of areas) {
      const item = register('area', name)
      item.matches.add(chat)
      if (item.parent) register('area', item.parent).matches.add(chat)
    }
    if (!areas.length) register('area', 'Без области').matches.add(chat)
  }
  const localize = (item: Option) => ({ ...item, label: directionLabel(item.label) })
  return [
    { title: tr('Занятия'), items: [...goals.values()].map(localize) },
    {
      title: tr('Области'),
      items: [...areas.values()]
        .filter((item) => item.matches.size || ['Технологии', 'Электроника'].includes(item.label))
        .map(localize),
    },
  ]
}
