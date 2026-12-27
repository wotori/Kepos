// Dependency-free wire contract for browsers and Node. No storage, model or UI.
export const format = 'kepos.tree/v1'
export const maxBytes = 4 * 1024 * 1024

/**
 * @typedef {{id:string, branch:string, question:string, answer:string}} Exchange
 * @typedef {{id:string, parent:string, folder?:string, title:string, at:string, side:'question'|'answer', start:number, quote:string}} Fork
 * @typedef {{format:typeof format, title:string, turns:Exchange[], branches:Fork[]}} TreeDocument
 */

function check(ok) {
  if (!ok) throw Error('Некорректные данные дерева Kepos.')
}
function text(value, limit) {
  check(typeof value === 'string' && value.length <= limit && value.trim())
}
function identifier(id, used) {
  check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id) && !used.has(id))
}
function record(row, keys) {
  check(
    row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every((k) => keys.includes(k)),
  )
}

/** Validate parsed JSON before use, including cross-references and order.
 * @param {unknown} input
 * @returns {TreeDocument}
 */
export function readTree(input) {
  const doc = /** @type {TreeDocument} */ (input)
  record(doc, ['format', 'title', 'turns', 'branches'])
  if (doc.format !== format) throw Error('Нужен файл kepos.tree/v1.')
  text(doc.title, 100)
  check(Array.isArray(doc.turns) && doc.turns.length > 0 && doc.turns.length <= 200)
  check(Array.isArray(doc.branches) && doc.branches.length <= 200)
  const turns = new Map()
  for (const turn of doc.turns) {
    record(turn, ['id', 'branch', 'question', 'answer'])
    identifier(turn.id, turns)
    text(turn.question, 8000)
    check(typeof turn.answer === 'string' && turn.answer.length <= 500000)
    turns.set(turn.id, turn)
  }
  const known = new Set(['root'])
  const forks = new Map()
  for (const b of doc.branches) {
    record(b, ['id', 'parent', 'folder', 'title', 'at', 'side', 'start', 'quote'])
    identifier(b.id, known)
    text(b.title, 100)
    text(b.quote, 2000)
    check(
      ['question', 'answer'].includes(b.side) &&
        Number.isInteger(b.start) &&
        b.start >= 0 &&
        b.start <= 500000,
    )
    check(known.has(b.parent) && turns.get(b.at)?.branch === b.parent)
    if (b.folder !== undefined) check(known.has(b.folder))
    known.add(b.id)
    forks.set(b.id, b)
  }
  const seen = new Set()
  for (const t of doc.turns) {
    check(t.branch === 'root' || seen.has(forks.get(t.branch)?.at))
    seen.add(t.id)
  }
  // Only traverse the graph after checking every row and reference.
  for (const b of doc.branches) {
    if (b.folder !== undefined) check(path(doc, b.folder).some((t) => t.id === b.at))
  }
  if (new TextEncoder().encode(JSON.stringify(doc)).length > maxBytes) throw Error('Дерево больше 4 МиБ.')
  return doc
}

/** @param {Pick<TreeDocument,'turns'|'branches'>} chat @param {string} branch @returns {Exchange[]} */
export function path(chat, branch) {
  const nodes = new Map(chat.branches.map((b) => [b.id, b]))
  const groups = new Map(),
    seen = new Set(),
    chain = []
  for (const turn of chat.turns) {
    if (!groups.has(turn.branch)) groups.set(turn.branch, [])
    groups.get(turn.branch).push(turn)
  }
  while (branch !== 'root') {
    const node = nodes.get(branch)
    if (!node || seen.has(branch)) throw Error('branch')
    seen.add(branch)
    chain.push(node)
    branch = node.parent
  }
  // Every fork points to the exact turn in its parent. Visit each layer once.
  const turns = []
  for (let i = chain.length; i >= 0; i--) {
    const layer = groups.get(chain[i]?.id ?? 'root') || []
    if (i === 0) {
      turns.push(...layer)
      break
    }
    const end = layer.findIndex((t) => t.id === chain[i - 1].at)
    if (end < 0) throw Error('anchor')
    turns.push(...layer.slice(0, end + 1))
  }
  return turns
}

/** Only user/assistant pairs on the selected path. The host supplies its system prompt.
 * @param {Pick<TreeDocument,'turns'|'branches'>} chat
 * @param {string} branch
 * @param {string} question
 * @returns {{role:'user'|'assistant',content:string}[]}
 */
export function context(chat, branch, question) {
  const turns = path(chat, branch)
  const messages = []
  function user(content, branch, first) {
    const b = first && chat.branches.find((b) => b.id === branch)
    return {
      role: 'user',
      content: b ? 'Цитата из беседы для уточнения: «' + b.quote + '»\n\n' + content : content,
    }
  }
  for (const t of turns.slice(-12))
    messages.push(user(t.question, t.branch, turns.find((x) => x.branch === t.branch) === t), {
      role: 'assistant',
      content: t.answer,
    })
  messages.push(user(question, branch, !turns.some((t) => t.branch === branch)))
  return messages
}

// The host owns IDs, persistence and inference. Edits return a new validated snapshot.
/** @param {string} title @param {Omit<Exchange,'branch'>} first */
export function createTree(title, first) {
  return readTree({ format, title, turns: [{ ...first, branch: 'root' }], branches: [] })
}

/** @param {TreeDocument} tree @param {Exchange} turn */
export function appendTurn(tree, turn) {
  return readTree({ ...tree, turns: [...tree.turns, turn] })
}

/** @param {TreeDocument} tree @param {Omit<Fork,'parent'>} fork */
export function forkTree(tree, fork) {
  const parent = tree.turns.find((turn) => turn.id === fork.at)?.branch
  return readTree({ ...tree, branches: [...tree.branches, { ...fork, parent }] })
}
