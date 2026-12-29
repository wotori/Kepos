import { tr, language } from '../i18n'
import type { Summary } from '../api/owner'

function start(chat: Summary) {
  const value = chat.createdAt
  return typeof value === 'number' && Math.abs(value) <= 8.64e15 ? value : undefined
}

// A project edit updates the repository's modification order. Even ties must
// stay in place, regardless of the order in which that index is returned.
export function newestFirst(a: Summary, b: Summary) {
  const left = start(a) ?? -Infinity
  const right = start(b) ?? -Infinity
  return left === right ? a.id.localeCompare(b.id) : right - left
}

const two = (n: number) => String(n).padStart(2, '0')
export function chatDate(chat: Summary) {
  const ms = start(chat)
  if (ms === undefined) return { day: tr('Без даты') }
  const date = new Date(ms)
  const parts = [two(date.getDate()), two(date.getMonth() + 1), date.getFullYear()]
  const day = (language() === 'zh-CN' ? parts.reverse() : parts).join('-')
  const time = two(date.getHours()) + ':' + two(date.getMinutes())
  const source = chat.estimatedDate
    ? tr('Приблизительно по дате изменения старого файла')
    : tr('Дата начала в Kepos')
  return {
    day,
    iso: date.toISOString(),
    time: (chat.estimatedDate ? '≈ ' : '') + time,
    title: source + ' · ' + day + ' ' + time,
  }
}
