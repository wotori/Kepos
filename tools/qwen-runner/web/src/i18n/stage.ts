import { language, tr, uiText } from './index'

// The host sends legacy progress strings, sometimes followed by a filename.
// Match only the known prefix and counters. A filename can itself be a label.
export function stageLabel(value: string) {
  if (language() === 'ru' || !value) return value
  const prefix = value.startsWith('Rust · ') ? 'Rust · ' : ''
  const body = value.slice(prefix.length)
  const exact = uiText(body)
  if (exact !== body) return prefix + exact

  const location = body.match(
    /^(?:Исправляю · (\d+) из (\d+) · )?строки (\d+)–(\d+) из (\d+) · правок (\d+)$/,
  )
  if (location) {
    const [, attempt, limit, start, end, lines, edits] = location
    const repair = attempt ? tr('Исправляю') + ' · ' + attempt + '/' + limit + ' · ' : ''
    return (
      prefix +
      repair +
      tr('строки') +
      ' ' +
      start +
      '–' +
      end +
      '/' +
      lines +
      ' · ' +
      tr('правок') +
      ' ' +
      edits
    )
  }
  const counter = body.match(/^(Готовлю ·|Исправляю ·|Контекст сжат · часть) (\d+) из (\d+)( · .*)?$/)
  if (counter) {
    const [, label, part, total, suffix = ''] = counter
    return prefix + uiText(label) + ' ' + part + '/' + total + suffix
  }
  const file = body.match(
    /^(Готовлю файл|Сохраняю|Проверяю запуск|Проверяю движение и выход|Проверяю исходную версию|Разбираю ошибку Python) · (.+)$/,
  )
  if (file) return prefix + uiText(file[1] + ' ·') + ' ' + file[2]
  return value
}
