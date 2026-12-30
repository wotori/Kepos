import { language, tr, uiText } from './index'

// Keep the exact approved filename, including any label-like text.
export function reviewError(value: string) {
  const at = value.lastIndexOf(' · ')
  if (language() === 'ru' || at < 1) return value
  const repeat = 'Модель повторила уже проверенный набор файлов. Исправление остановлено.'
  const detail = value.slice(at + 3)
  const repeated = detail.endsWith(' ' + repeat)
  const reason = repeated ? detail.slice(0, -repeat.length - 1) : detail
  const line = reason.match(/ Строка (\d+)\.$/)
  const source = line ? reason.slice(0, line.index) : reason
  const translated = uiText(source)
  if (translated === source) return value
  return (
    value.slice(0, at + 3) +
    translated +
    (line ? tr('Строка') + ' ' + line[1] + '。' : '') +
    (repeated ? tr(repeat) : '')
  )
}

// The host sends legacy progress strings, sometimes followed by a filename.
// Match only the known prefix and counters. A filename can itself be a label.
export function stageLabel(value: string) {
  if (language() === 'ru' || !value) return value
  const prefix = value.startsWith('Rust · ') ? 'Rust · ' : ''
  const body = value.slice(prefix.length)
  const site = body.match(/^Читаю сайт · (\d+) из (\d+)$/)
  if (site) return tr('Читаю сайт') + ' · ' + site[1] + '/' + site[2]
  const continuation = body.match(/^Продолжаю ответ · (\d+\/\d+)$/)
  if (continuation) return tr('Продолжаю ответ') + ' · ' + continuation[1]
  const exact = uiText(body)
  if (exact !== body) return prefix + exact
  const summary = 'Сжимаю сводку файла · '
  if (body.startsWith(summary)) return prefix + tr('Сжимаю сводку файла') + ' · ' + body.slice(summary.length)

  const location = body.match(
    /^(?:(Замен выполнено|По плану) · (\d+) из (\d+) · )?(Контекст сжат · )?(?:Исправляю · (\d+) из (\d+) · )?строки (\d+)–(\d+) из (\d+) · правок (\d+)$/,
  )
  if (location) {
    const [, kind, completed, total, compressed, attempt, limit, start, end, lines, edits] = location
    const repair = attempt ? tr('Исправляю') + ' · ' + attempt + '/' + limit + ' · ' : ''
    return (
      prefix +
      (completed ? uiText(kind) + ' · ' + completed + '/' + total + ' · ' : '') +
      (compressed ? tr('Контекст сжат') + ' · ' : '') +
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
  const counter = body.match(
    /^(Готовлю ·|Исправляю ·|План сверен ·|Контекст сжат · часть) (\d+) из (\d+)( · .*)?$/,
  )
  if (counter) {
    const [, label, part, total, suffix = ''] = counter
    return prefix + uiText(label) + ' ' + part + '/' + total + suffix
  }
  const file = body.match(
    /^(Готовлю файл|Сохраняю|Проверяю запуск|Проверяю движение и выход|Сверяю вывод|Проверяю исходную версию|Разбираю ошибку Python) · (.+)$/,
  )
  if (file) return prefix + uiText(file[1] + ' ·') + ' ' + file[2]
  return value
}
