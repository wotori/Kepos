import { programFile, supported } from './file-request.mjs'

// Only the current user's request can grant an operation and a destination.
// A model may decline or narrow these permissions, never expand them.
const courtesy =
  /^(?:(?:а|ну|ты|вы|давай(?:те)?|пожалуйста|можешь|можете|сможешь|можно|мне|сразу|теперь|please|(?:can|could|would) you)[,\s]+)+/iu
const verbs = {
  create:
    /^(?:созд(?:ай(?:те)?|ать)|сдела(?:й(?:те)?|ть)|напиши(?:те)?|написать|сгенерируй(?:те)?|сохрани(?:те|ть)?|запиши(?:те)?|create|write|make|build|save)(?!\p{L})/iu,
  edit: /^(?:исправь(?:те)?|исправить|поправь(?:те)?|почини(?:те|ть)?|добав(?:ь(?:те)?|ить)|поменяй(?:те)?|измени(?:те|ть)?|обнови(?:те|ть)?|доработай(?:те)?|переделай(?:те)?|fix|edit|update|modify|add)(?!\p{L})/iu,
  run: /^(?:запусти(?:те|ть)?|проверь(?:те)? запуск|run|test)(?!\p{L})/iu,
}
const operations = /** @type {const} */ (['create', 'edit', 'run'])

// A negative instruction about *displaying* code still permits the task.
// A negative instruction about *launching* it allows creation only.
const noDisplay =
  /(?:не (?:показывай(?:те)?|выводи(?:те)?|выводя) (?:мне )?код(?: в чат)?|код (?:в чат )?не (?:показывай|выводи)|без вывода кода(?: в чат)?|(?:do not|don't) show (?:the )?code)(?!\p{L})/giu
const noRun =
  /(?:не запускай(?:те)?|не (?:(?:надо|нужно) )?запускать|без запуска|без выполнения|(?:do not|don't) run|without running)(?!\p{L})/giu
const declined =
  /(?:^|[^\p{L}])(?:не(?! (?:работает|запускается|компилируется))|нет|без (?:записи|создания|сохранения|файла)|not|don't|without saving)(?!\p{L})/iu
const chatOnly =
  /(?:^|[^\p{L}])(?:только (?:текст|пример|код|ответ)|(?:в|для) чат[ае]?|покаж(?:и|ите)|показать|выведи|пришли|расскажи|объясни|объяснить|подскажи|что такое|как (?:мне |можно )?(?:создать|написать|сделать|запустить|работает)|show|display|explain|how to|code only)(?!\p{L})/iu

// A path-like token that cannot be validated must not fall back to main.py.
// Actual home containment, branch ownership and symlinks are checked by workspace.
function target(text) {
  if (/(?:^|\s)["'«\x60][^"'«»\x60\s]+\s[^"'«»\x60]*\.[a-z]+["'»\x60]/iu.test(text)) return
  let name = ''
  for (const word of text.split(/[\s,;:!?'"«»()\x60]+/u)) {
    const part = word.replace(/\.$/, '')
    if (!/[~\/\\]|\.[\p{L}\p{N}_]/u.test(part)) continue
    if (name || part.length > 512 || /[\\$]/.test(part)) return
    const local = part.replace(/^(?:~\/|\/(?:Users|home)\/[\p{L}\p{N}_][\p{L}\p{N}_.-]*\/)/u, '')
    if (local === part && part.includes('/')) return
    const folders = local.split('/')
    if (!supported.test(folders.pop()) || folders.length > 12) return
    if (folders.some((s) => !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,80}$/u.test(s))) return
    if (/^(?:library|appdata)$/i.test(folders[0])) return
    name = part
  }
  return name
}

/**
 * An empty name means only the already-authorized file may be used.
 * @param {string} question
 */
export function actionIntent(question) {
  if (typeof question !== 'string' || question.length > 8000 || /\x00|\x60{3}|&&|\|/.test(question)) return
  const request = question
    .trim()
    .replace(/\s+/g, ' ')
    .replace(courtesy, '')
    .replace(/^на (питоне|python|javascript|js) (написать|напиши|создать|создай) /iu, '$2 на $1 ')
    .replace(/,? пожалуйста[,.!?]*$/iu, '')
  const display = request.replace(noDisplay, '')
  const text = display.replace(noRun, '')
  if (declined.test(text) || chatOnly.test(text)) return
  const operation = operations.find((key) => verbs[key].test(text))
  if (!operation) return
  const supplied = target(request)
  if (supplied === undefined) return
  const rest = text
    .replace(verbs[operation], '')
    .replace(/^[,\s]+(?:пожалуйста[,\s]+)?/iu, '')
    .trim()
  const name = supplied || (operation === 'create' ? programFile('Напиши ' + rest) : '')
  if (name === undefined || (operation === 'edit' && !rest)) return
  const run = display === text && (!name || /\.(?:py|m?js)$/i.test(name))
  if (operation === 'run') {
    const subject = rest
      .replace(supplied, '')
      .replace(/[\x60'«»",.!?]/g, '')
      .trim()
      .replace(/(?:^| )и проверь(?: запуск)?$/iu, '')
    if (
      !run ||
      !/^(?:(?:этот|эту|текущий|текущую|мою|the|this|current) )?(?:его|её|ее|это|файл|скрипт|игру|код|программу|приложение|it|file|script|program|code)?$/iu.test(
        subject,
      )
    )
      return
  }
  return { name, explicit: !!supplied, operation, run }
}
