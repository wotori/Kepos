export const supported =
  /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,89}\.(?:html?|css|js|mjs|jsx|tsx?|py|json|md|txt|csv|sql|rs|go|java|cpp|c|h|swift|kt|rb|sh|yaml|yml|xml|toml)$/iu

// Only infer a draft from a direct request with one unambiguous filename.
// Only the user message for this turn can suggest a name, never the model response.
const create =
  /(?:^|[^\p{L}])(?:создай(?:те)?|создать|сделай(?:те)?|сохрани(?:те|ть)?|запиши(?:те)?|напиши(?:те)?|create|save|write)(?!\p{L})/iu
const explain =
  /(?:^|[^\p{L}])(?:не\s+(?:созда|дела|сохран|запи|пиши)|как\s+(?:мне\s+)?(?:созда|сохран|записа|написа)|how (?:do i|to)|do not|don't)/iu
const candidate =
  /(?:^|[\s"'«(\x60:])((?:~\/)?[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,89}\.[a-z]{1,5})(?=$|[\s"'»)\x60,;!?]|\.(?:\s|$))/giu

/** @param {string} question */
export function requestedFile(question) {
  if (!create.test(question) || explain.test(question) || question.includes('\x60\x60\x60')) return
  const matches = new Set()
  for (const [, name] of question.matchAll(candidate)) {
    if (supported.test(name.replace(/^~\//, ''))) matches.add(name)
  }
  if (matches.size !== 1) return
  const [name] = matches
  if (
    !name.startsWith('~/') &&
    !/(?:файл|скрипт|file|script|сохрани|запиши|создай|save|create)/iu.test(question)
  )
    return
  return name
}
