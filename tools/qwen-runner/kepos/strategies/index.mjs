import { once } from './once.mjs'
import { repair } from './repair.mjs'

/**
 * Контракт стратегии создания и правки файлов. На каждом шаге стратегия получает
 * неизменяемую задачу и историю неудачных попыток от первой до последней.
 * Возвращает указания генератору для следующей попытки или null для остановки.
 * Исполнитель управляет моделью, проверками, лимитами, отменой и записью.
 * Успех завершает цикл сразу. Код модели не выбирает и не загружает стратегию.
 *
 * @typedef {Readonly<{request:string, name:string, source:string|null, maxRepairs:number, interactive?:boolean}>} Task
 * @typedef {Readonly<{source?:string, diagnostic:string}>} Failure
 * @typedef {{instruction:string, source?:string, diagnostic?:string}} Draft
 * @typedef {(task:Task, failures:ReadonlyArray<Failure>) => Draft|null} Strategy
 */

/** @type {Readonly<Record<"once"|"repair",Strategy>>} */
export const strategies = Object.freeze({ once, repair })
