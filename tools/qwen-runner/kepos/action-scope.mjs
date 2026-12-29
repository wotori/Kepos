// The parser sees only the current instruction on a disposable local channel.
// The owner independently checks its scope and retains the live retry handle.
import { isDeepStrictEqual } from 'node:util'
import { actionIntent } from './action-intent.mjs'
import { CoreTransportError, withCore } from './core-transport.mjs'

const list =
  /^(?:покажи|перечисли|какие|список) (?:мне )?файл(?:ы|ов)(?: есть)? (?:в (?:этой |текущей )?(?:ветке|папке чата)|этой ветки|чата)[?.!]?$/iu

const repeat =
  /^(?:попробуй(?:те)? (?:ещ[её] раз|снова)|повтори(?:те)?(?: ещ[её] раз)?|давай ещ[её] раз|try again|retry)(?:,? (?:но |but )?(без запуска|без выполнения|не запускай(?:те)?|without running|do not run|don['’]t run))?[!.?]*$/iu

function clause(data) {
  if (
    list.test(data.question.trim()) ||
    /^(?:list|show)(?: the)? files in this (?:branch|chat)[?.!]?$/i.test(data.question.trim())
  )
    return { operation: 'list' }
  const again = repeat.exec(data.question.trim())
  if (again) return { operation: 'repeat', run: !again[1] }
  return actionIntent(data.question)
}

function recovered(retry, intent) {
  return {
    ...retry,
    retry: true,
    run: retry.run && intent.run !== false,
    ...(intent.expected && { expected: intent.expected }),
    ...(intent.reply && { reply: intent.reply, instruction: intent.instruction }),
  }
}

// Compatibility for the plain Node host.
export function candidate(data, previous, retry) {
  const intent = clause(data)
  // A diagnostic reports an existing program. A retry of an earlier failed
  // creation would be an unrelated operation even if the filename matches.
  if (intent?.traceback || intent?.condition) return intent
  if (!data.activeFile && (intent?.operation === 'repeat' || intent?.operation === 'edit')) {
    if (retry && (!intent?.name || intent.name === retry.name)) return recovered(retry, intent)
    if (!intent?.name && previous) return { operation: 'missing' }
  }
  if (
    !intent ||
    intent.operation === 'repeat' ||
    (!intent.name && !data.activeFile && intent.operation === 'edit')
  )
    return
  return intent
}

// Independent ceiling on the facts sent to the long-lived controller.
function facts(intent) {
  if (!intent) return { kind: 'unclear' }
  const named = !!intent.name
  const check = intent.run === true
  const reply = intent.reply ?? 'standard'
  if (intent.traceback) return { kind: 'diagnostic', check, reply }
  if (intent.condition) return { kind: 'conditional', named }
  switch (intent.operation) {
    case 'list':
      return { kind: 'list' }
    case 'run':
      return { kind: 'run', named }
    case 'repeat':
      return { kind: 'repeat', check }
    case 'edit':
      return { kind: 'edit', named, check, reply }
    case 'create':
      return { kind: 'create', check, reply }
    default:
      throw new CoreTransportError()
  }
}

export async function inspectInstruction(question, signal) {
  const parsed = await withCore(signal, (send) => send({ type: 'parse_instruction', question }))
  if (parsed.type !== 'instruction') throw new CoreTransportError()
  // Serialized diagnostics omit optional stack-frame fields. Never grant a
  // file or a launch on disagreement, or silently retry using the other parser.
  const intent = parsed.intent === null ? undefined : clause({ question })
  if (
    !isDeepStrictEqual(parsed.intent, JSON.parse(JSON.stringify(intent ?? null))) ||
    !isDeepStrictEqual(parsed.action, facts(intent))
  )
    throw new CoreTransportError()
  return { intent, action: parsed.action }
}

export async function resolveIntent(request, data, previous, retry, agent, files, signal) {
  const { intent, action } = await inspectInstruction(data.question, signal)
  const active = data.activeFile
  const matches =
    !intent?.name ||
    active?.name === intent.name ||
    (active && intent.traceback && files.sameHomeFile?.(intent.name, active.name))
  const target = !active ? 'none' : matches ? 'matched' : 'conflict'
  // Only an in-memory receipt from this exact branch can supply a new
  // creation target. An edit naming a different file cannot consume it.
  const sameFile =
    retry?.operation === 'create' && !!retry.name && (!intent?.name || retry.name === intent.name)
  const recovery = sameFile ? (retry.run ? 'check_allowed' : 'draft_only') : 'absent'
  const probe = {
    action,
    target,
    recovery,
    previous: !!previous,
    strategy: agent.strategy,
    max_repairs: agent.maxRepairs,
  }
  const choice = await request({ type: 'resolve_intent', probe })
  if (
    choice.type === 'clarify' &&
    ['action', 'attachment', 'program', 'missing', 'retry'].includes(choice.reason)
  )
    return { reason: choice.reason }

  // The host independently verifies its own scope before invoking the router.
  // Never construct a path, run permission or reply preference from a response.
  const allowedRetry =
    sameFile && !!previous && !active && (action.kind === 'repeat' || action.kind === 'edit')
  if (!intent || choice.type !== 'intent_ready' || choice.retry !== allowedRetry || target === 'conflict')
    throw new CoreTransportError()
  const selected = choice.retry ? recovered(retry, intent) : intent
  if (
    selected.operation === 'repeat' ||
    choice.operation !== selected.operation ||
    choice.check !== (selected.run === true) ||
    choice.reply !== (selected.reply ?? 'standard') ||
    choice.traceback !== !!selected.traceback ||
    choice.condition !== (selected.condition ?? 'always') ||
    (['edit', 'run'].includes(selected.operation) && !selected.name && !active)
  )
    throw new CoreTransportError()
  return { intent: selected }
}
