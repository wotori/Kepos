import rules from '../../kepos-core/src/library/rules.json' with { type: 'json' }
// Small, deterministic suggestions for the library, including trees that have
// never been reflected. Use questions and labels only. Do not infer from replies.
const goals = rules.goals.map(([name, pattern]) => [name, new RegExp(pattern, 'u')])
const areas = rules.areas.map(([name, parent, pattern]) => [name, parent, new RegExp(pattern, 'u')])

export const purposes = goals.map(([name]) => String(name))
export const subjects = areas.map(([name, parent]) => ({ name: String(name), parent: String(parent) }))

export function classifyTree(chat) {
  const normalize = (text) =>
    text
      .toLowerCase()
      .replaceAll('ё', 'е')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
  const topics = (chat.topics ?? []).flatMap((t) => [
    t.title,
    t.type,
    t.category,
    ...(Array.isArray(t.tags) ? t.tags : []),
  ])
  const parts = [
    chat.title,
    ...chat.branches.map((b) => b.title),
    ...topics,
    ...chat.turns.map((t) => t.question),
  ]
  const source = normalize(parts.filter(Boolean).join(' '))
  return {
    goals: goals.filter(([, rule]) => rule.test(source)).map(([name]) => name),
    areas: areas.filter(([, , rule]) => rule.test(source)).map(([name]) => name),
  }
}

export function validateDirections(input) {
  function list(items, allowed) {
    if (!Array.isArray(items) || items.length > 32) throw Error('directions')
    const labels = new Map()
    for (const item of items) {
      if (typeof item !== 'string') throw Error('directions')
      const name = item.normalize('NFC').trim().replace(/\s+/gu, ' ')
      const key = name.toLowerCase().replaceAll('ё', 'е')
      if (
        !name ||
        name.length > 48 ||
        /\p{C}/u.test(name) ||
        key === 'без области' ||
        (allowed && !allowed.includes(name))
      )
        throw Error('directions')
      if (!labels.has(key)) labels.set(key, subjects.find((s) => s.name.toLowerCase() === key)?.name ?? name)
    }
    return [...labels.values()]
  }
  return { goals: list(input?.goals, purposes), areas: list(input?.areas) }
}
