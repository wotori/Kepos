/**
 * Одна попытка. Передаём модели исходную задачу и, для правки, текущий файл.
 * После ошибки сразу останавливаемся. Подходит для сравнения качества первого
 * ответа разных моделей при одинаковых проверках и без повторных затрат.
 *
 * @type {import('./index.mjs').Strategy}
 */
export function once(task, failures) {
  if (failures.length) return null
  return {
    instruction: 'При редактировании сохрани остальную функциональность.',
    source: task.source ?? undefined,
  }
}
