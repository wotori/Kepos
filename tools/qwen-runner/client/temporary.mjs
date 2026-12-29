import profiles from '../../kepos-core/src/library/power.json' with { type: 'json' }

// Rebuild a fresh root conversation from completed exchanges only. No supplied
// identifiers, branches, notes, settings or arbitrary metadata enter storage.
function readings(data) {
  if (typeof data?.mode !== 'string' || !Object.hasOwn(profiles, data.mode)) throw Error('meter')
  if (
    !Number.isFinite(data.seconds) ||
    data.seconds < 0 ||
    !Number.isSafeInteger(data.samples) ||
    data.samples < 0
  )
    throw Error('meter')
  const result = { mode: data.mode, seconds: data.seconds, samples: data.samples }
  if (['battery', 'system', 'package'].includes(data.source)) result.source = data.source
  for (const key of ['wh', 'watts', 'batteryPct', 'tokens', 'cpuPct', 'tempC', 'threads']) {
    if (Number.isFinite(data[key]) && data[key] >= 0) result[key] = data[key]
  }
  return result
}

export function temporaryConversation(turns, uuid) {
  if (!Array.isArray(turns) || !turns.length) throw Error('turns')
  if (turns.length > 200) throw Error('context')
  return {
    id: uuid(),
    createdAt: Date.now(),
    branches: [],
    notes: [],
    turns: turns.map(({ question, answer, model, energy }) => {
      if (
        typeof question !== 'string' ||
        !question.trim() ||
        question.length > 8000 ||
        typeof answer !== 'string' ||
        answer.length > 64000 ||
        typeof model !== 'string' ||
        !model.trim() ||
        model.length > 170
      )
        throw Error('turn')
      const turn = { id: uuid(), branch: 'root', question, answer, model }
      if (energy !== undefined) turn.energy = readings(energy)
      return turn
    }),
  }
}
