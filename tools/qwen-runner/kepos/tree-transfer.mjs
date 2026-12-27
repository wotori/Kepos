import { format, readTree } from '../tree/document.mjs'
import { shortTitle } from '../titles.mjs'

// Rebuild both sides from an allowlist. Local IDs, model names, annotations,
// generated ideas, paths and settings are never part of the exchange.
function copy(chat, next) {
  const questions = new Map(chat.turns.map((t, i) => [t.id, next('q', i)]))
  const branches = new Map(chat.branches.map((b, i) => [b.id, next('b', i)]))
  branches.set('root', 'root')
  return {
    title: chat.title || shortTitle(chat.turns[0].question),
    turns: chat.turns.map(({ id, branch, question, answer }) => ({
      id: questions.get(id),
      branch: branches.get(branch),
      question,
      answer,
    })),
    branches: chat.branches.map(({ id, parent, folder, title, at, side, start, quote }) => ({
      id: branches.get(id),
      parent: branches.get(parent),
      ...(folder ? { folder: branches.get(folder) } : {}),
      title,
      at: questions.get(at),
      side,
      start,
      quote,
    })),
  }
}
export function exportTree(chat) {
  return readTree({ format, ...copy(chat, (kind, i) => kind + (i + 1)) })
}
export function importTree(input, randomUUID) {
  const chat = copy(readTree(input), () => randomUUID())
  return {
    ...chat,
    id: randomUUID(),
    notes: [],
    turns: chat.turns.map((t) => ({ ...t, model: '' })),
    branches: chat.branches.map((b) => ({ ...b, titleMode: 'manual' })),
  }
}
