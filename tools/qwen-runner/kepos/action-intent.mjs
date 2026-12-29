import { programFile, supported } from './file-request.mjs'
import { pythonTraceback } from './python-traceback.mjs'

// Only the current user's request can grant an operation and a destination.
// A model may decline or narrow these permissions, never expand them.
const courtesy =
  /^(?:(?:а|ну|ты|вы|давай(?:те)?|пожалуйста|можешь|можете|сможешь|сможете|можно|мне|сразу|теперь|ещ[ёе]|please|now|let['’]s|(?:can|could|would) you)[,\s]+)+/iu

// Match change requests before the general creation verb «сделай» / "make".
// «Добавим» alone may be a question or a statement. Require «давай» for that form.
const actions = /** @type {const} */ ([
  ['edit', /^(?:сдела(?:й(?:те)?|ть)(?:,? пожалуйста)?,? (?:так,? )?чтобы|make it so(?: that)?)(?!\p{L})/iu],
  [
    'edit',
    /^сдела(?:й(?:те)?|ть)(?:,? пожалуйста)?,? (?=(?:игру|змейку|программу|е[ёе]|его) (?:лучше|быстрее|медленнее|интереснее|сложнее|проще)(?!\p{L}))/iu,
  ],
  ['edit', /^make (?=(?:it|the game|the snake|the program) (?:better|faster|slower|harder|easier)\b)/iu],
  [
    'edit',
    /^(?:добавим|исправим|поменяем|изменим|обновим|доработаем|переделаем|улучшим|сделаем,? (?:так,? )?чтобы)(?!\p{L})/iu,
    /давай/iu,
  ],
  [
    'edit',
    /^(?:исправь(?:те)?|исправить|поправь(?:те)?|поправить|почини(?:те|ть)?|добав(?:ь(?:те)?|ить)|поменя(?:й(?:те)?|ть)|(?:из|за)мени(?:те|ть)?|обнови(?:те|ть)?|доработа(?:й(?:те)?|ть)|передела(?:й(?:те)?|ть)|улучши(?:те|ть)?|fix|edit|update|modify|replace|improve|add)(?!\p{L})/iu,
  ],
  [
    'create',
    /^(?:созд(?:ай(?:те)?|ать)|сдела(?:й(?:те)?|ть)|напиши(?:те)?|написать|сгенерируй(?:те)?|сохрани(?:те|ть)?|запиши(?:те)?|create|write|make|build|save)(?!\p{L})/iu,
  ],
  ['run', /^(?:запусти(?:те|ть)?|проверь(?:те)? запуск|run|test)(?!\p{L})/iu],
])

// A negative instruction about *displaying* code still permits the task.
// A negative instruction about *launching* it allows creation only.
const noDisplay =
  /(?:не (?:показывай(?:те)?|выводи(?:те)?|выводя) (?:мне )?код(?: в чат[еа]?)?|код (?:в чат )?не (?:показывай|выводи)|без вывода кода(?: в чат[еа]?)?|без кода в чате|(?:do not|don't) show (?:the )?code)(?!\p{L})/giu
const noRun =
  /(?:не запускай(?:те)?|не (?:(?:надо|нужно) )?запускать|без запуска|без выполнения|(?:do not|don't) run|without running)(?!\p{L})/giu
const declined =
  /(?:^|[^\p{L}])(?:не(?! (?:работает|запускается|компилируется))|нет|без (?:записи|создания|сохранения|файла|изменени[яй]|правок)|not|don['’]t|without (?:saving|editing|changing|writing))(?!\p{L})/iu
const chatOnly =
  /(?:^|[^\p{L}])(?:только (?:текст|пример|код|ответ)|(?:в|для) чат[ае]?|покаж(?:и|ите)|показать|выведи|пришли|расскажи|объясни|объяснить|подскажи|предложи|посоветуй|что такое|как (?:мне |можно )?(?:создать|написать|сделать|добавить|доработать|улучшить|запустить|работает)|show|display|explain|how to|code only|in chat|suggest)(?!\p{L})/iu
const examples =
  /(?:^|[^\p{L}])(?:пример(?:а|ы)?|демонстраци[юи]|examples?|demonstration|advice)(?!\p{L}|\.\p{L})/iu

// Only a standalone key sequence in a controls phrase can contain these slashes.
const keys =
  /( (?:управлени(?:е|ем|я)|клавиши|кнопки|keys|controls)(?: на)? )W\/A\/S\/D(?=$|[\s,;:!?]|\.(?:\s|$))/giu

// A reply preference has no authority. Split only a complete, known suffix.
// The first clause alone must authorize the action, target and execution.
const replyForms = /** @type {const} */ ([
  ['launch', /^(?:дай|покажи|скажи)(?:те)? (?:мне )?команду (?:для )?запуска$/iu],
  ['launch', /^(?:скажи|расскажи|объясни|покажи)(?:те)?,? как (?:его |е[её] )?запустить$/iu],
  ['cause', /^объясни(?:те)? причину(?: ошибки)?$/iu],
  ['overview', /^(?:расскажи|объясни)(?:те)?,? как (?:он|она|оно|это) работает$/iu],
])

function splitRequest(question) {
  const input = question.trim().replace(/\s+/gu, ' ')
  const clause =
    /,? и (?=(?:(?:скажи|покажи|расскажи|объясни)(?:те)?|дай(?:те)? (?:мне )?команду)(?!\p{L}))/iu.exec(input)
  if (!clause) return { instruction: question }
  const suffix = input.slice(clause.index + clause[0].length).replace(/(?:,? пожалуйста)?[.!?]*$/iu, '')
  const reply = replyForms.find(([, pattern]) => pattern.test(suffix))?.[0]
  if (!reply || /[\r\n;&|]/u.test(question)) return
  const instruction = input.slice(0, clause.index)
  // Don't split inside quoted prose. Balanced single-token names are fine.
  const unquoted = instruction.replace(/"[^"\s]+"|'[^'\s]+'|«[^«»\s]+»|“[^“”\s]+”|\x60[^\x60\s]+\x60/gu, '')
  if (/["'«»“”\x60]/u.test(unquoted)) return
  return { instruction, reply }
}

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

function directRequest(question) {
  if (/\x60{3}|&&|\|/.test(question)) return
  const input = question.trim().replace(/\s+/g, ' ')
  const prefix = input.match(courtesy)?.[0] ?? ''
  let request = input
    .slice(prefix.length)
    .replace(keys, '$1WASD')
    .replace(/ W\/A\/S\/D(?= (?:keys|controls)\b)/giu, ' WASD')
    .replace(/^на (питоне|python|javascript|js) (написать|напиши|создать|создай) /iu, '$2 на $1 ')
    .replace(/,? пожалуйста[,.!?]*$/iu, '')
  // Object-first requests still require a direct verb AND a destination.
  // Never infer an action from quoted instructions or an arbitrary sentence.
  const inverted =
    /^([\p{L}-]+(?: [\p{L}-]+){0,3}) (?:можешь|можете|сможешь|сможете) (сделать|написать|создать) в (?=[~/])/iu
  const subject = request.match(inverted)?.[1]
  if (
    subject &&
    !/^(?:как|зачем|когда|где|что|почему|если|кто|какой|сколько|разве|правда|ты ли)(?!\p{L})/iu.test(subject)
  )
    request = request.replace(inverted, '$2 $1 в ')
  const display = request.replace(noDisplay, '')
  const text = display.replace(noRun, '')
  if (declined.test(text) || chatOnly.test(text) || examples.test(text)) return
  const match = actions.find(([, verb, requires]) => verb.test(text) && (!requires || requires.test(prefix)))
  if (!match) return
  const [operation, verb] = match
  const supplied = target(request)
  if (supplied === undefined) return
  const rest = text
    .replace(verb, '')
    .replace(/^[,\s]+(?:пожалуйста[,\s]+)?/iu, '')
    .trim()
  const name = supplied || (operation === 'create' ? programFile('Напиши ' + rest) : '')
  if (name === undefined || (operation === 'edit' && !/[\p{L}\p{N}]/u.test(rest))) return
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

function diagnosticInstruction(text) {
  // In a follow-up with an actual failure, colloquial feature requests such
  // as «и я бы добавил» (also a mistyped initial) are requests for a change.
  return text
    .replace(/^(?:и|а)\s+(?:(?:ещ[её]|также)\s+)?/iu, '')
    .replace(/^я бы [дж]обавила?(?=[\s,])/iu, 'Добавь')
    .replace(/^я (?:бы хотела?|хотела? бы),? чтобы /iu, 'Сделай так, чтобы ')
    .replace(/^(исправь|поправь|почини|fix)[.!?]*$/iu, '$1 ошибку')
}

/**
 * An empty name means only the already-authorized file may be used.
 * A diagnostic can narrow an edit to one script. It cannot grant a create,
 * recover an earlier failed creation, or authorize a standalone launch.
 * @param {string} question
 */
export function actionIntent(question) {
  if (typeof question !== 'string' || question.length > 8000 || question.includes('\0')) return
  const hasTrace = question.includes('Traceback (most recent call last):')
  const trace = hasTrace ? pythonTraceback(question) : undefined
  if (hasTrace && (!trace || target(trace.name) !== trace.name)) return
  const request = splitRequest(trace?.instruction ?? question)
  if (!request) return
  const instruction = trace ? diagnosticInstruction(request.instruction) : request.instruction
  const intent = directRequest(instruction)
  if (!intent || (request.reply && intent.operation === 'run')) return
  const action = request.reply ? { ...intent, reply: request.reply, instruction } : intent
  if (!trace) return action
  if (intent.operation !== 'edit' || (intent.name && intent.name !== trace.name)) return
  return { ...action, name: trace.name, explicit: true, traceback: trace.diagnostic, instruction }
}
