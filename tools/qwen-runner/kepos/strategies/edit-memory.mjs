// The Rust editor owns the summary. Before including any excerpt in a prompt,
// bind it to a substitution actually accepted in this task. No persisted state.
import { CoreTransportError } from '../core-transport.mjs'

const expect = (ok) => {
  if (!ok) throw new CoreTransportError()
}
const line = (n) => Number.isSafeInteger(n) && n >= 1 && n <= 16384

// Only ask for a plan if the user has quoted at least two different full
// lines. No source, diagnostic or previous turns are sent to the planner.
export async function planEdits({ ask, stage }, task, planner) {
  const { request, source } = task
  const lines = source.split('\n').map((s) => s.trim())
  const counts = new Map()
  for (const s of lines) if (s.length >= 3 && s.length <= 128) counts.set(s, (counts.get(s) ?? 0) + 1)
  const quoted = new Set([...counts].filter(([s, n]) => n === 1 && request.includes(s)).map(([s]) => s))
  if (quoted.size < 2) return []
  expect(typeof planner?.instruction === 'string' && planner.instruction && planner.limit === 256)
  stage('Rust · Уточняю список замен…')
  expect(planner.properties?.targets?.type === 'array' && Object.keys(planner.properties).length === 1)
  const { targets } = await ask(
    [
      { role: 'system', content: planner.instruction },
      { role: 'user', content: request },
    ],
    planner.properties,
    planner.limit,
    'route',
  )
  if (!targets.length) return []
  const previous = targets.map((s) => s.old.trim())
  const next = targets.map((s) => s.new.trim())
  if (
    previous.length !== quoted.size ||
    previous.length < 2 ||
    previous.length > 4 ||
    new Set([...previous, ...next]).size !== 2 * previous.length ||
    previous.some((s) => !quoted.has(s)) ||
    next.some((s) => s.length < 3 || s.length > 128 || !request.includes(s) || counts.has(s))
  )
    return null
  return previous.map((old, index) => ({ old, new: next[index] }))
}

export function remainingEdits(targets, ids) {
  expect(
    Array.isArray(ids) &&
      ids.length > 0 &&
      ids.every(
        (id, i) => Number.isSafeInteger(id) && id >= 0 && id < targets.length && (!i || id > ids[i - 1]),
      ),
  )
  return ids.map((id) => targets[id])
}

export function validateTargets(source, targets) {
  if (!targets.length) return
  const lines = source.split('\n').map((s) => s.trim())
  expect(
    targets.every(
      (pair) => !lines.includes(pair.old) && lines.filter((line) => line === pair.new).length === 1,
    ),
  )
}

export function editMemory(maxRepairs) {
  const accepted = []
  let failedRevision = null
  return {
    applied(revision, { old, new: replacement }) {
      if (accepted.length === 3) accepted.shift()
      accepted.push({ revision, old, new: replacement })
    },
    failed(revision) {
      failedRevision = revision
    },
    read(reply, { revision, steps, repairs, window }) {
      expect(
        reply?.type === 'edit_summary' &&
          reply.revision === revision &&
          reply.steps === steps &&
          reply.repairs === repairs,
      )
      const memory = reply.memory
      expect(
        memory &&
          memory.failedRevision === failedRevision &&
          memory.stepsLeft === 11 - steps &&
          memory.stepsLeft > 0 &&
          memory.repairsLeft === maxRepairs - repairs &&
          Array.isArray(memory.changedAtByRevision) &&
          memory.changedAtByRevision.length === revision &&
          memory.changedAtByRevision.every(line) &&
          Array.isArray(memory.visited) &&
          memory.visited.length <= 3 &&
          memory.visited.every(
            (span) =>
              Array.isArray(span) &&
              span.length === 2 &&
              span.every(line) &&
              span[0] <= span[1] &&
              span[1] <= window.lines,
          ) &&
          Array.isArray(memory.recent) &&
          memory.recent.length === accepted.length,
      )
      const recent = memory.recent.map((row, i) => {
        const patch = accepted[i]
        expect(row && row.revision === patch.revision && typeof row.clipped === 'boolean')
        for (const key of ['old', 'new']) {
          const value = row[key]
          expect(
            typeof value === 'string' &&
              Array.from(value).length <= 48 &&
              (row.clipped ? patch[key].includes(value) : patch[key] === value),
          )
        }
        return { revision: row.revision, old: row.old, new: row.new, clipped: row.clipped }
      })
      return {
        changedAtByRevision: memory.changedAtByRevision,
        failedRevision,
        stepsLeft: memory.stepsLeft,
        repairsLeft: memory.repairsLeft,
        ...(recent.length && { recent }),
        ...(memory.visited.length && { visited: memory.visited }),
      }
    },
  }
}
