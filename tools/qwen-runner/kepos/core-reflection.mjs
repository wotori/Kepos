// Use positional references on the wire. Titles, tags, prompts and repository
// identifiers stay in the host, including when a model renames a topic.
import { topology } from './core-history.mjs'
import { withCore, CoreTransportError } from './core-transport.mjs'
import { parseGroups, reflectionMessages, reflectionError } from './reflection.mjs'

const within = (value, size) => Number.isInteger(value) && value >= 0 && value < size
function check(condition) {
  if (!condition) throw new CoreTransportError()
}

// Publication can refer only to this snapshot. Original labels and sources
// survive when subsequent questions join an earlier topic.
function materialize({ type, buckets }, { saved, turns }, additions, groups) {
  if (type === 'invalid_reflection') throw Error(reflectionError)
  check(type === 'partitioned' && Array.isArray(buckets) && buckets.length <= 12)
  const remaining = new Set(turns.map((t) => t.id))
  const fresh = new Set(groups.flatMap((g, i) => (g.existing === null ? [i] : [])))
  check(buckets.length === saved.length + fresh.size)
  const topics = buckets.map((bucket, i) => {
    check(Array.isArray(bucket?.turns) && bucket.turns.length > 0)
    const members = bucket.turns.map((index) => {
      check(within(index, turns.length) && remaining.delete(turns[index].id))
      return turns[index].id
    })
    if (i < saved.length) {
      const original = saved[i]
      check(bucket.saved === i && bucket.group === null && original.turns.every((id) => members.includes(id)))
      if (members.length === original.turns.length) return original
      return { ...original, sources: original.sources ?? original.turns, turns: members }
    }
    check(bucket.saved === null && fresh.delete(bucket.group))
    const { numbers, ...labels } = additions[bucket.group]
    return { ...labels, turns: members }
  })
  check(!remaining.size && !fresh.size)
  return topics
}

export async function nativeReflection(request, signal) {
  const { snapshot } = request
  const { turns, saved, covered } = snapshot
  const positions = new Map(turns.map((t, i) => [t.id, i]))
  const topics = saved.map((topic) => topic.turns.map((id) => positions.get(id)))
  const tree = topology(snapshot, 'root')
  const { type, pending, hints, limit } = await withCore(signal, (send) =>
    send({ type: 'reflect', tree, topics }),
  )
  signal.throwIfAborted()
  check(type === 'reflected' && Array.isArray(pending) && Array.isArray(hints))
  check(
    pending.length === turns.length - covered.size && pending.length > 0 && hints.length === pending.length,
  )
  check(Number.isInteger(limit) && limit > 0 && limit <= 400 && limit * pending.length <= 8000)
  const selected = pending.map((index, i) => {
    check(within(index, turns.length) && !covered.has(turns[index].id) && (!i || index > pending[i - 1]))
    check(hints[i] === null || (Number.isInteger(hints[i]) && hints[i] >= 1 && hints[i] <= saved.length))
    return turns[index]
  })
  return {
    pending: pending.length,
    messages: reflectionMessages(saved, selected, limit, hints),
    async apply(raw) {
      const additions = parseGroups(raw, pending.length)
      const groups = additions.map(({ title, numbers }) => {
        const existing = saved.findIndex((topic) => topic.title.toLowerCase() === title.toLowerCase())
        return { numbers, existing: existing < 0 ? null : existing }
      })
      const decision = await withCore(signal, (send) =>
        send({ type: 'partition', total: turns.length, topics, groups }),
      )
      signal.throwIfAborted()
      return request.apply(materialize(decision, snapshot, additions, groups))
    },
  }
}
