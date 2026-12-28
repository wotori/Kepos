import { createHash } from 'node:crypto'
import { failureMessage } from './http.mjs'

// Per local host/session. Remember request fingerprints and receipt IDs only.
// Re-read history before replaying a response. An interrupted or pruned request
// must never count as a new authorization, even if it lacks a receipt.
function fingerprint(data) {
  const canonical = JSON.stringify(data, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
  return createHash('sha256').update(canonical).digest('hex')
}

const conflict = {
  status: 409,
  error: 'Запрос уже принят. Проверьте результат в истории перед повтором.',
}

// Keep transport metadata independent of both field order and optional
// payloads such as truncated thinking deltas or the final energy meter.
function eventType(event) {
  if ('error' in event) return 'error'
  if ('id' in event) return 'result'
  if ('text' in event) return 'delta'
  for (const key of ['stage', 'context', 'budget', 'meter', 'plan', 'characters', 'thinking']) {
    if (key in event) return key
  }
  throw Error('event')
}

export function turnLedger(chats, resumeFile) {
  const requests = new Map()
  // Called with the model slot held, after admission and memory preflight.
  async function run(data, openStream, execute) {
    const { requestId, branch } = data
    const hash = fingerprint(data)
    const previous = requests.get(requestId)
    let seq = 0,
      write,
      ended = false
    const emit = (event) => {
      if (ended) return
      const type = eventType(event)
      ended = type === 'error' || type === 'result'
      if (type === 'result') {
        event = { ...event, branch }
        requests.set(requestId, { hash, id: event.id, turn: event.turn })
      }
      write({ ...event, type, requestId, seq: ++seq })
    }
    function start() {
      write = openStream()
      return emit
    }
    if (previous) {
      if (previous.hash !== hash || !previous.turn) return conflict
      const { id, turn } = previous
      let view
      try {
        view = chats.edit('/read', { id, branch })
      } catch {
        return conflict
      }
      const row = view.turns.at(-1)
      if (row?.id !== turn || row.branch !== branch || !row.execution) return conflict
      start()
      emit({ text: row.answer })
      emit({
        id,
        turn,
        execution: row.execution,
        energy: row.energy,
        activeFile: resumeFile(view, turn),
      })
      return { streamed: true }
    }
    if (chats.tasks?.pending(requestId) || chats.tasks?.recorded(requestId)) return conflict
    if (requests.size >= 128) requests.delete(requests.keys().next().value)
    requests.set(requestId, { hash })
    try {
      return await execute(start)
    } catch (error) {
      if (!write) throw error
      const uncertain = error.code === 'outcome_unknown'
      const stale = ['ENOENT', 'branch', 'stale'].includes(error.code || error.message)
      emit({
        code: uncertain ? 'outcome_unknown' : stale ? 'stale' : 'generation',
        error: uncertain
          ? 'Результат неизвестен. Проверьте файл и историю перед повтором.'
          : failureMessage(error),
      })
      return { streamed: true }
    }
  }
  run.has = (requestId) => requests.has(requestId)
  return run
}
