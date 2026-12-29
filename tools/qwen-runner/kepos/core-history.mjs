// The repository captures a consistent snapshot synchronously. No subprocess
// runs in a database transaction. Only topology crosses the stdio boundary.
import { formatContext } from '../tree/document.mjs'
import { recallWindow } from './core-recall.mjs'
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

export async function beginNative(chats, data, signal) {
  signal?.throwIfAborted()
  const { snapshot, ...job } = chats.prepareTurn(data)
  const { chat, branch, question, system, turns } = snapshot
  const tree = topology(chat, branch)
  const { type, path, start, quotes } = await withCore(signal, (request) =>
    request({ type: 'lineage', tree }),
  )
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
  const messages = [
    { role: 'system', content: system },
    ...formatContext(chat, branch, question, retained, quotes),
  ]
  // Only saved text conversations have a history extract. Never augment
  // the input to an action, file review, attachment or structured call.
  const canRecall =
    turns.length > 1 &&
    data.selection?.mode !== 'agent' &&
    data.file === undefined &&
    data.attachment === undefined
  return { ...job, messages, ...(canRecall ? { reserve: recallWindow(turns, question, start) } : {}) }
}
