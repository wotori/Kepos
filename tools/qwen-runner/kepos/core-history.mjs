// The private SQLite reader can select topology and fetch the prompt in
// one snapshot. The decision process never receives the conversation text.
import { formatContext } from '../tree/document.mjs'
import { recallWindow } from './core-recall.mjs'
import { nativeReply } from './core-chat.mjs'
import { withCore, CoreTransportError } from './core-transport.mjs'

export function topology(chat, branch, deriveParents = false) {
  const ids = new Map([['root', 0]])
  chat.branches.forEach((b, i) => ids.set(b.id, i + 1))
  const positions = new Map(chat.turns.map((t, i) => [t.id, i]))
  return {
    branch: ids.get(branch),
    turns: chat.turns.map((t) => ids.get(t.branch)),
    forks: chat.branches.map(({ parent, at, variant }) => ({
      // Public graph snapshots omit parent. The anchor's actual owner is
      // independent of the sidebar folder a nested branch was opened from.
      parent: ids.get(deriveParents ? chat.turns[positions.get(at)]?.branch : parent),
      at: positions.get(at),
      variant: variant === true,
    })),
  }
}

export async function beginNative(chats, data, signal, reader, expected) {
  signal?.throwIfAborted()
  const canRecall =
    data.selection?.mode !== 'agent' && data.file === undefined && data.attachment === undefined
  const prompt =
    data.id && reader
      ? await reader.prompt(data.id, data.branch ?? 'root', canRecall, signal, expected, data.question)
      : undefined
  signal?.throwIfAborted()
  const { snapshot, ...job } = chats.prepareTurn(data, prompt?.chat)
  const { chat, branch, question, turns } = snapshot
  // The reader can delegate to the host on a concurrent change or a legacy
  // document. Pin the exact snapshot used by finish() on both paths.
  if (
    expected !== undefined &&
    (expected.length !== turns.length || !turns.every((t, i) => t.id === expected[i]))
  )
    throw Error('stale')
  const { selection, system, maxTokens, reply } = await withCore(signal, async (request) => {
    const selection = prompt?.selection ?? (await request({ type: 'lineage', tree: topology(chat, branch) }))
    return { selection, ...(await nativeReply(request, data, question)) }
  })
  const { type, path, start, quotes } = selection
  signal?.throwIfAborted()

  // Never resolve an index outside the exact branch protected by finish().
  // The host checks the full path, including ancestors omitted from the prompt.
  if (
    type !== 'selected' ||
    !Array.isArray(path) ||
    path.length !== turns.length ||
    !path.every((index, i) => Number.isSafeInteger(index) && chat.turns[index] === turns[i]) ||
    start !== Math.max(0, path.length - 12) ||
    !Array.isArray(quotes) ||
    quotes.length !== path.length - start + 1 ||
    !quotes.every((flag) => typeof flag === 'boolean')
  )
    throw new CoreTransportError()
  const retained = path.slice(start).map((i) => chat.turns[i])
  const prepared = prompt?.prepared
  if (retained.some((t) => typeof t.question !== 'string' || (!prepared && typeof t.answer !== 'string')))
    throw new CoreTransportError()
  if (
    prepared &&
    (prepared.messages.length !== retained.length * 2 + 1 ||
      !prepared.messages.every(
        (m, i) =>
          m?.role === (i % 2 ? 'assistant' : 'user') &&
          typeof m.content === 'string' &&
          Object.keys(m).length === 2,
      ) ||
      (canRecall && turns.length > 1 ? !prepared.memory : prepared.memory !== null))
  )
    throw new CoreTransportError()
  if (prompt) {
    const forks = new Map(chat.branches.map((b) => [b.id, b]))
    let previous = turns[start - 1]?.branch
    for (const [i, owner] of [...retained.map((t) => t.branch), branch].entries()) {
      const fork = forks.get(owner)
      if (
        quotes[i] !== (owner !== 'root' && owner !== previous && !fork?.variant) ||
        (quotes[i] && typeof fork?.quote !== 'string')
      )
        throw new CoreTransportError()
      if (prepared) {
        const content = prepared.messages[2 * i].content
        const raw = retained[i]?.question ?? question
        const prefix = quotes[i] ? 'Цитата из беседы для уточнения: «' + fork.quote + '»\n\n' : ''
        if (content !== prefix + raw) throw new CoreTransportError()
        // Keep the host's previous-turn contract without another copy on the wire.
        if (retained[i] && retained[i] === job.previous)
          job.previous = { ...job.previous, answer: prepared.messages[2 * i + 1].content }
      }
      previous = owner
    }
  }
  const messages = [
    { role: 'system', content: system },
    ...(prepared?.messages ?? formatContext(chat, branch, question, retained, quotes)),
  ]
  // Only saved text conversations have a history extract. Never augment
  // the input to an action, file review, attachment or structured call.
  return {
    ...job,
    maxTokens,
    reply,
    messages,
    ...(canRecall && turns.length > 1
      ? { reserve: recallWindow(turns, question, start, prepared?.memory) }
      : {}),
  }
}
