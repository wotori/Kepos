import type { DialogueRecord, DialogueTurn, OwnerApi } from '../api/owner'
import { tr } from '../i18n'

type Reader = Pick<OwnerApi, 'call'>
export type DialogueDocument = Omit<DialogueRecord, 'id' | 'more'> & { format: 'kepos.dialogue'; version: 1 }

function incomplete() {
  return Error(tr('Не удалось получить все данные.'))
}

export async function readDialogue(api: Reader, id: string, signal: AbortSignal, before?: number) {
  signal.throwIfAborted()
  const page = await api.call('/art/dialogues', { action: 'read', id, before }, signal)
  signal.throwIfAborted()
  if (!('turns' in page) || page.id !== id) throw incomplete()
  return page
}

// Export an allowlist, including nested fields. Local archive identifiers,
// provider previews and any future session metadata must stay on the host.
function portableTurn(turn: DialogueTurn): DialogueTurn {
  const { number, cue, model, at, elapsedMs, thinking, fallback, attempt, policy, context } = turn
  const { topic, title, body, source, accent, durationSecs } = turn.card
  const event = context.interaction
  return {
    number,
    ...(turn.delivery && { delivery: { style: turn.delivery.style, length: turn.delivery.length } }),
    context: {
      recent: context.recent,
      recalled: context.recalled,
      ...(event && {
        interaction: {
          actor: event.actor,
          target: event.target,
          action: event.action,
          priorStress: event.priorStress,
          stress: event.stress,
          priorTrust: event.priorTrust,
          trust: event.trust,
        },
      }),
    },
    card: { topic, title, body, source, accent, durationSecs },
    cue,
    model,
    at,
    elapsedMs,
    thinking,
    fallback,
    attempt,
    policy,
  }
}

// Turns are append-only. Freeze the high-water mark with the first read,
// then walk exclusively backwards, even if a live dialogue keeps growing.
export async function dialogueSnapshot(
  api: Reader,
  id: string,
  signal: AbortSignal,
): Promise<DialogueDocument> {
  const first = await readDialogue(api, id, signal)
  const { topic, seed, created, updated, count } = first
  const pages: DialogueTurn[][] = []
  let page = first
  let next = count + 1
  for (;;) {
    const start = next - page.turns.length
    const hasEarlier = start > 1
    if (
      page.created !== created ||
      page.seed !== seed ||
      page.topic !== topic ||
      page.count < count ||
      start < 1 ||
      (page.more && !page.turns.length) ||
      page.more !== hasEarlier ||
      page.turns.some((turn, index) => turn.number !== start + index)
    )
      throw incomplete()
    pages.push(page.turns.map(portableTurn))
    if (!page.more) break
    next = start
    page = await readDialogue(api, id, signal, next)
  }
  const { setting, participants } = first.scene
  return {
    format: 'kepos.dialogue',
    version: 1,
    topic,
    scene: {
      ...(first.scene.controller === 'model' && { controller: first.scene.controller }),
      setting,
      participants: participants.map(({ name, role, goal, style, behavior }) => ({
        name,
        role,
        goal,
        ...(style && { style }),
        ...(behavior && {
          behavior: {
            drive: behavior.drive,
            empathy: behavior.empathy,
            resolve: behavior.resolve,
            curiosity: behavior.curiosity,
          },
        }),
      })),
    },
    seed,
    created,
    updated,
    count,
    turns: pages.reverse().flat(),
  }
}

// A generated line is plain text, never an embedded link, image or HTML tag.
function plain(text: string) {
  return text.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>!|#~&]/g, '\\$&')
}

export function dialogueMarkdown(doc: DialogueDocument) {
  const iso = (ms: number) => new Date(ms).toISOString()
  const lines = [
    '# ' + plain(doc.topic),
    iso(doc.created) + ' — ' + iso(doc.updated),
    'KEPOS · ' + doc.format + '/v' + doc.version + ' · seed=' + doc.seed + ' · count=' + doc.count,
  ]
  if (doc.scene.setting) lines.push('**' + tr('Обстановка') + '** · ' + plain(doc.scene.setting))
  lines.push('## ' + tr('Собеседники'))
  for (const { name, role, goal } of doc.scene.participants) {
    lines.push('**' + plain(name) + '** · ' + plain(role))
    if (goal) lines.push(tr('Личная цель') + ' · ' + plain(goal))
  }
  lines.push('## ' + tr('Ход беседы'))
  for (const turn of doc.turns) {
    if (turn.cue) lines.push('> **' + tr('Ваша реплика') + '** · ' + plain(turn.cue))
    lines.push(
      '### ' + turn.number + ' · ' + plain(turn.card.title),
      plain(turn.card.body),
      [
        iso(turn.at),
        turn.elapsedMs + ' ms',
        'model=' + plain(turn.model),
        'policy=' + plain(turn.policy),
        ...(turn.delivery
          ? [
              'style=' + plain(turn.delivery.style),
              'length=' + plain(turn.delivery.length),
              'chars=' + [...turn.card.body].length,
            ]
          : []),
        'recent=' + (turn.context.recent.join(',') || '—'),
        'recalled=' + (turn.context.recalled.join(',') || '—'),
        'attempt=' + turn.attempt,
        'thinking=' + turn.thinking,
        'fallback=' + turn.fallback,
      ].join(' · '),
    )
  }
  return lines.join('\n\n') + '\n'
}

export function downloadDialogue(doc: DialogueDocument, format: 'json' | 'md') {
  const markdown = format === 'md'
  const text = markdown ? dialogueMarkdown(doc) : JSON.stringify(doc, null, 2) + '\n'
  const url = URL.createObjectURL(
    new Blob([text], {
      type: markdown ? 'text/markdown;charset=utf-8' : 'application/json',
    }),
  )
  const link = document.createElement('a')
  link.download =
    'kepos-' + new Date(doc.created).toISOString().slice(0, 19).replaceAll(':', '-') + '.dialogue.' + format
  link.href = url
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
