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
// Only a standalone function input contract, never a file/path or a list of
// prohibitions. Use this for the veto check only. The model sees the full task.
const inputContract =
  /([.!] )не (?:из)?меняй(?:те)? (?:исходный|входной) (?:список|массив)(?=[.!](?: |$)|$)/giu
const namedFunction = /(?:^| )функци[юя] [a-z_]\w*\( *[a-z_]\w*(?: *, *[a-z_]\w*)* *\)/iu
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

/** @param {string} question */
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
/** @param {string} text */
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
    if (!supported.test(folders.pop() ?? '') || folders.length > 12) return
    if (folders.some((s) => !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,80}$/u.test(s))) return
    if (/^(?:library|appdata)$/i.test(folders[0])) return
    name = part
  }
  return name
}

// A probe may grant one conditional edit, never a general follow-up task.
// Match the whole second clause, including a possible recheck of the same file.
const probeVerb = /^(?:(?:проверь(?:те)?|проверить)(?: запуск)?|запусти(?:те|ть)?|run|test|check)(?=[ ,])/iu
const condition =
  /(?:^|[^\p{L}\p{N}_./-])(?:если|if|unless|when|при условии|в случае|только при|при (?:сбое|ошибке))(?![\p{L}\p{N}_/-]|\.[\p{L}\p{N}])/iu
const russianProbe = {
  join: /,? (?:и|а),? |, /iu,
  file: /^(?:файла?|скрипта?|программ[уы]) /iu,
  attached:
    /^(?:его|е[её]|это|(?:(?:этот|эту|текущий|текущую|этого|этой|текущего|текущей) )?(?:файла?|скрипта?|программ[ыу]|игр[ыу]|кода?))$/iu,
  before: /^если (.+?)(?:, | [—–-] )(?:то )?(.+)$/iu,
  after: /^(.+?),? (?:(?:только|лишь) )?если (.+)$/iu,
  failure:
    /^(?:(?:(?:он|она|оно|программа|скрипт|файл|игра) )?(?:падает|упад[её]т|не (?:работает|запускается|запустится|заработает))|(?:есть|будет|возникнет|появится) ошибка|(?:есть|будут|возникнут|появятся) ошибки|запуск завершится с ошибкой)$/iu,
  repair: /^(?:исправь(?:те)?|исправить|почини(?:те|ть)?|поправь(?:те)?)(?: (?:его|е[её]|их|ошибк[уи]))?$/iu,
  errors: / ошибк(?:и,? (?:(?:только|лишь) )?если они есть|у,? (?:(?:только|лишь) )?если она есть)$/iu,
  recheck: /,? и (?:проверь(?:те)?(?: запуск)?|запусти(?:те)?)(?: ещ[её] раз| снова| повторно)?$/iu,
}
const englishProbe = {
  join: /,? and,? |, /iu,
  file: /^(?:the )?(?:file|script|program) /iu,
  attached: /^(?:it|(?:(?:the|this|current) )?(?:file|script|program|game|code))$/iu,
  before: /^if (.+?)(?:, | [—–-] )(?:then )?(.+)$/iu,
  after: /^(.+?),? (?:only )?if (.+)$/iu,
  failure:
    /^(?:(?:it|the (?:program|script|game)) (?:fails|crashes|(?:does not|doesn['’]t) (?:run|start|work))|there (?:is an error|are errors))$/iu,
  repair: /^fix(?: it| (?:the )?errors?)?$/iu,
  errors: / errors,? (?:only )?if any$/iu,
  recheck: /,? and (?:retest|(?:run|test|check)(?: it)? again)$/iu,
}

/**
 * @param {string} input
 * @param {string} verb
 */
function conditionalEdit(input, verb) {
  const rules = /^[a-z]/i.test(verb) ? englishProbe : russianProbe
  const rest = input.slice(verb.length).replace(/^,? (?:пожалуйста|please),? /iu, ' ')
  const join = rules.join.exec(rest)
  if (!join) return
  const subject = rest.slice(0, join.index).trim()
  const name = target(input)
  if (name === undefined) return
  if (name) {
    // Only the probe itself may supply a path. Quotes can wrap a filename alone.
    const file = subject.replace(rules.file, '')
    if (
      !/\.(?:py|m?js)$/i.test(name) ||
      ![name, '"' + name + '"', "'" + name + "'", '«' + name + '»', '\x60' + name + '\x60'].includes(file)
    )
      return
  } else if (subject ? !rules.attached.test(subject) : !/(?: запуск$|^запусти|^run$)/iu.test(verb)) return
  const tail = rest.slice(join.index + join[0].length).replace(rules.recheck, '')
  const before = rules.before.exec(tail)
  if (before) {
    if (!rules.failure.test(before[1]) || !rules.repair.test(before[2])) return
  } else {
    const after = rules.after.exec(tail)
    if (!after || !rules.repair.test(after[1])) return
    if (!rules.failure.test(after[2]) && !rules.errors.test(tail)) return
  }
  return /** @type {const} */ ({
    operation: 'edit',
    name,
    explicit: !!name,
    run: true,
    condition: 'on_failure',
  })
}

// A condition on the user's permission is not a feature specification.
// Check the original clause before discarding "do not run" or the target.
const guardedVerb =
  /(?:^|[ ,;:])(?:исправь(?:те)?|исправить|исправим|почини(?:те|ть)?|поправь(?:те)?|поправить|запусти(?:те|ть)?|запускай(?:те)?|запускать|проверь(?:те)? запуск|fix|repair|run|launch|test)(?=$|[ ,;:!?.])/iu

/**
 * @param {string} request
 * @param {RegExp} verb
 * @param {string} name
 */
function guardedPermission(request, verb, name) {
  const marker = condition.exec(request)
  if (!marker) return false
  if (guardedVerb.test(request)) return true
  const first = request.slice(0, marker.index)
  if (/(?:^| )(?:чтобы|so that),?$/iu.test(first)) return false
  const predicate = request
    .slice(marker.index + marker[0].length)
    .trim()
    .replace(/[.!?]+$/, '')
  if (russianProbe.failure.test(predicate) || englishProbe.failure.test(predicate)) return true
  if (
    /^(?:(?:это )?(?:можно|нужно|возможно|безопасно|разрешено)|possible|safe|needed|necessary)$/iu.test(
      predicate,
    )
  )
    return true
  const head = first
    .replace(verb, '')
    .replace(name, '')
    .replace(/[,'"\x60«»]/gu, '')
    .replace(/(?:^| )(?:только|лишь|only)$/iu, '')
    .trim()
  // “Измени demo.py, если …” addresses the file itself, whereas
  // “Добавь паузу, если нажата клавиша P” describes program behaviour.
  return !head || russianProbe.attached.test(head) || englishProbe.attached.test(head)
}

/** @param {string} question */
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
  if (chatOnly.test(text) || examples.test(text)) return
  const match = actions.find(([, verb, requires]) => verb.test(text) && (!requires || requires.test(prefix)))
  if (!match) return
  const [operation, verb] = match
  const supplied = target(request)
  if (supplied === undefined || guardedPermission(request, verb, supplied)) return
  const creatingFunction =
    operation === 'create' && /\.(?:py|m?js)$/i.test(supplied) && namedFunction.test(text)
  if (declined.test(creatingFunction ? text.replace(inputContract, '$1') : text)) return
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

/** @param {string} text */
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
 * @returns {ReturnType<typeof conditionalEdit> | (NonNullable<ReturnType<typeof directRequest>> & {
 *   condition?: never, reply?: 'launch'|'cause'|'overview', instruction?: string, expected?: string,
 *   traceback?: NonNullable<ReturnType<typeof pythonTraceback>>['diagnostic']
 * })}
 */
export function actionIntent(question) {
  if (typeof question !== 'string' || question.length > 8000 || question.includes('\0')) return
  const marker = /(?:^|\n)[ \t]*(?:ожидаемый вывод|expected output)[ \t]*:/iu.exec(question)
  if (!marker) return parseAction(question)
  // Never authorize an action from the value of an assertion. Check only
  // the verb and destination on the preceding line, independently of Rust.
  const base = question.slice(0, marker.index).trim()
  const tail = question.slice(marker.index + marker[0].length).trimEnd()
  const expected = tail.trimStart()
  if (
    /[\r\n\u2028\u2029]/u.test(base) ||
    /[\r\n]/u.test(tail) ||
    !expected ||
    expected.length > 256 ||
    !expected.isWellFormed() ||
    /[\p{Cc}\u2028-\u202e\u2066-\u2069\ufeff]/u.test(expected)
  )
    return
  const action = parseAction(base)
  if (!action?.run || 'condition' in action || 'traceback' in action) return
  return { ...action, expected }
}

/** @param {string} question */
function parseAction(question) {
  if (condition.test(question)) {
    const input = question
      .trim()
      .replace(/\s+/gu, ' ')
      .replace(courtesy, '')
      .replace(/^(?:сначала|first),? /iu, '')
      .replace(courtesy, '')
    const probe = input.match(probeVerb)?.[0]
    if (probe) {
      // Never let suffix stripping, traceback extraction or an ordinary edit
      // reinterpret a rejected condition as unconditional permission.
      if (/[\p{Cc}\u2028\u2029]/u.test(question)) return
      return conditionalEdit(input.replace(/(?:,? (?:пожалуйста|please))?[.!?]*$/iu, ''), probe)
    }
  }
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
