import { once } from './once.mjs'

/**
 * Исправление по результату проверки. Начинаем с той же генерации, что и once.
 * При ошибке даём модели только последний неудачный вариант и его диагностику.
 * Если ответ нельзя разобрать, используем последний доступный текст. Исходная
 * задача остаётся неизменной. Первая генерация не расходует лимит исправлений.
 *
 * Повторяем до первой успешной проверки или maxRepairs исправлений. Вызовы
 * последовательны. Отмена, исчерпание лимита частей и недоступность изоляции
 * останавливают цикл в исполнителе без дополнительных обращений к модели.
 * Проверка запуска подтверждает только старт программы.
 *
 * @type {import('./index.mjs').Strategy}
 */
export function repair(task, failures) {
  const count = failures.length
  if (!count) return once(task, failures)
  if (count > task.maxRepairs) return null
  return {
    instruction:
      'Исправление ' +
      count +
      ' из ' +
      task.maxRepairs +
      '. Исправь ошибку из diagnostic, сохрани назначение программы.',
    source: failures.findLast((step) => step.source !== undefined)?.source ?? task.source ?? undefined,
    diagnostic: failures[count - 1].diagnostic,
  }
}
