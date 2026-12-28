import { format, sharedFormat, readTree } from '../tree/document.mjs'
import { shortTitle } from '../titles.mjs'

// Rebuild both sides from an allowlist. Local IDs, personal
// notes, model names, paths and settings never cross the boundary.
function copy(chat, next, shared) {
  const questions = new Map(chat.turns.map((t, i) => [t.id, next('q', i)]))
  const branches = new Map(chat.branches.map((b, i) => [b.id, next('b', i)]))
  branches.set('root', 'root')
  return {
    title: chat.title || shortTitle(chat.turns[0].question),
    ...(shared && chat.topics
      ? {
          topics: chat.topics.map(({ title, turns }) => ({
            title,
            turns: turns.map((id) => questions.get(id)),
          })),
        }
      : {}),
    turns: chat.turns.map(({ id, branch, question, answer, ideas }) => ({
      id: questions.get(id),
      branch: branches.get(branch),
      question,
      answer,
      ...(shared && Array.isArray(ideas)
        ? {
            ideas: ideas.map(({ text, quote, start }) => ({
              text,
              quote,
              start,
            })),
          }
        : {}),
    })),
    branches: chat.branches.map(({ id, parent, folder, variant, title, at, side, start, quote }) => ({
      id: branches.get(id),
      parent: branches.get(parent),
      ...(variant ? { variant: true } : {}),
      ...(folder ? { folder: branches.get(folder) } : {}),
      title,
      at: questions.get(at),
      side,
      start,
      quote,
    })),
  }
}
export function exportTree(chat, view) {
  const data = copy(chat, (kind, i) => kind + (i + 1), !!view)
  if (!view) return readTree({ format, ...data })
  const structure = view.structure === 'topics' && !data.topics ? 'original' : view.structure
  return readTree({
    format: sharedFormat,
    ...data,
    view: { layout: view.layout, structure },
  })
}
export function importTree(input, randomUUID) {
  const doc = readTree(input)
  const chat = copy(doc, () => randomUUID(), !!doc.view)
  return {
    ...chat,
    ...(doc.view ? { treeView: { ...doc.view } } : {}),
    id: randomUUID(),
    notes: [],
    turns: chat.turns.map((t) => ({ ...t, model: '' })),
    branches: chat.branches.map((b) => ({ ...b, titleMode: 'manual' })),
  }
}
