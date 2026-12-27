export const supported =
  /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,89}\.(?:html?|css|js|mjs|jsx|tsx?|py|json|md|txt|csv|sql|rs|go|java|cpp|c|h|swift|kt|rb|sh|yaml|yml|xml|toml)$/iu

// Only infer a draft from a direct request with one unambiguous filename.
// Only the user message for this turn can suggest a name, never the model response.
const create =
  /(?:^|[^\p{L}])(?:создай(?:те)?|создать|сделай(?:те)?|сохрани(?:те|ть)?|запиши(?:те)?|напиши(?:те)?|написать|create|save|write)(?!\p{L})/iu
const explain =
  /(?:^|[^\p{L}])(?:не\s+(?:созда|дела|сохран|запи|пиши)|как\s+(?:(?:мне|можно)\s+)?(?:созда|сохран|записа|написа)|how (?:do i|to)|do not|don't)/iu
const candidate =
  /(?:^|[\s"'«(\x60:])((?:(?:~?\/)(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,80}\/){0,12})?[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,89}\.[a-z]{1,5})(?=$|[\s"'»)\x60,;!?]|\.(?:\s|$))/giu

/** @param {string} question */
export function requestedFile(question) {
  if (
    !create.test(question) ||
    explain.test(question) ||
    /(?:без|не)\s+(?:созда|сохран|запис|файл)|\bwithout saving\b/iu.test(question) ||
    question.includes('\x60\x60\x60')
  )
    return
  const matches = new Set()
  for (const [, name] of question.matchAll(candidate)) {
    if (!supported.test(name.slice(name.lastIndexOf('/') + 1))) return
    matches.add(name)
  }
  if (matches.size !== 1) return
  const [name] = matches
  if (
    !name.includes('/') &&
    !/(?:файл|скрипт|программу|file|script|program|сохрани|запиши|создай|save|create)/iu.test(question)
  )
    return
  return name
}

/** Only a direct programming task can create a new file in the chat's own folder.
 * @param {string} question */
export function programFile(question) {
  const name = requestedFile(question)
  if (name) return name
  if (
    !create.test(question) ||
    explain.test(question) ||
    /[\/\\~\x60]|\.\w{1,6}\b|(?:без|не)\s+(?:созда|сохран|запис|файл)|только (?:текст|код)|не\s+напиши|программ[уы]\s+(?:трениров|обучен|питан|курс|передач|мероприят|концерт)|\b(?:just show|without saving)\b/iu.test(
      question,
    )
  )
    return
  const task =
    /(?:^|[^\p{L}])(?:напиши(?:те)?|создай(?:те)?|сделай(?:те)?|написать|создать|write|create)\s+(?:[\p{L}\p{N}+#-]+\s+){0,6}(?:программу|скрипт|утилиту|мини-?игру|игру|веб-?страницу|сайт|приложение|script|program|game|app|website)(?!\p{L})/iu
  // A game title can stand in for «игру» when the language is explicit.
  if (!task.test(question)) {
    const snake =
      /^(?:напиши(?:те)?|создай(?:те)?|сделай(?:те)?|написать|создать|write|create)\s+(?:(?:на (?:питоне|пайтоне|python)|python|терминальную|консольную|простую|мне|в терминале|terminal|console|simple)\s+){0,4}(?:мини[ -]?)?(?:змейку|snake)(?!\p{L})/iu
    if (!snake.test(question) || !/(?:^| )(?:питоне|пайтоне|python)(?!\p{L})/iu.test(question)) return
  }
  for (const [pattern, file] of languages) if (pattern.test(question)) return file
  if (/\b(?:java|php|kotlin|ruby|swift|lua|scala|perl|c#)\b|на си(?!\p{L})/iu.test(question)) return
  return 'main.py'
}

/** @type {Array<[RegExp,string]>} */
const languages = [
  [/\bpython\b|питон|пайтон/iu, 'main.py'],
  [/\bhtml5?\b|веб-?страницу|сайт|\bwebsite\b/iu, 'index.html'],
  [/\b(?:javascript|js|node)\b/iu, 'main.js'],
  [/\b(?:typescript|ts)\b/iu, 'main.ts'],
  [/\b(?:bash|sh|shell)\b/iu, 'script.sh'],
  [/\brust\b/iu, 'main.rs'],
  [/\b(?:go|golang)\b/iu, 'main.go'],
  [/\bc\+\+|\bcpp\b/iu, 'main.cpp'],
]
