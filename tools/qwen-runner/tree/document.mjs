// Dependency-free wire contract for browsers and Node. No storage, model or UI.
export const format = 'kepos.tree/v1'
export const sharedFormat = 'kepos.tree/v2'
export const maxBytes = 4 * 1024 * 1024

/**
 * @typedef {{text:string, quote:string, start:number}} TreeIdea
 * @typedef {{title:string, turns:string[]}} TreeTopic
 * @typedef {{layout:'lines'|'crown', structure:'original'|'topics'}} TreeView
 * @typedef {{id:string, branch:string, question:string, answer:string, ideas?:TreeIdea[]}} Exchange
 * @typedef {{id:string, parent:string, folder?:string, variant?:true, title:string, at:string, side:'question'|'answer', start:number, quote:string}} Fork
 * @typedef {{title:string, turns:Exchange[], branches:Fork[]}} TreeBase
 * @typedef {TreeBase & ({format:typeof format, view?:never, topics?:never} | {format:typeof sharedFormat, view:TreeView, topics?:TreeTopic[]})} TreeDocument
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
  const shared = doc?.format === sharedFormat
  const keys = ['format', 'title', 'turns', 'branches']
  record(doc, shared ? [...keys, 'view', 'topics'] : keys)
  if (doc.format !== format && !shared) throw Error('Нужен файл kepos.tree/v1 или kepos.tree/v2.')
  text(doc.title, 100)
  check(Array.isArray(doc.turns) && doc.turns.length > 0 && doc.turns.length <= 200)
  check(Array.isArray(doc.branches) && doc.branches.length <= 200)
  const turns = new Map()
  const fields = ['id', 'branch', 'question', 'answer']
  if (shared) fields.push('ideas')
  for (const turn of doc.turns) {
    record(turn, fields)
    identifier(turn.id, turns)
    text(turn.question, 8000)
    check(typeof turn.answer === 'string' && turn.answer.length <= 500000)
    if (turn.ideas !== undefined) {
      check(Array.isArray(turn.ideas) && turn.ideas.length <= 3)
      for (const idea of turn.ideas) {
        record(idea, ['text', 'quote', 'start'])
        text(idea.text, 100)
        text(idea.quote, 240)
        check(
          Number.isInteger(idea.start) && idea.start >= 0 && turn.answer.startsWith(idea.quote, idea.start),
        )
      }
    }
    turns.set(turn.id, turn)
  }
  if (shared) {
    record(doc.view, ['layout', 'structure'])
    check(['lines', 'crown'].includes(doc.view.layout))
    check(['original', 'topics'].includes(doc.view.structure))
    if (doc.view.structure === 'topics') check(doc.topics !== undefined)
    if (doc.topics !== undefined) {
      check(
        doc.turns.length >= 2 &&
          Array.isArray(doc.topics) &&
          doc.topics.length > 0 &&
          doc.topics.length <= 12,
      )
      const assigned = new Set()
      for (const topic of doc.topics) {
        record(topic, ['title', 'turns'])
        text(topic.title, 72)
        check(Array.isArray(topic.turns) && topic.turns.length > 0)
        for (const id of topic.turns) {
          check(turns.has(id) && !assigned.has(id))
          assigned.add(id)
        }
      }
    }
  }
  const known = new Set(['root'])
  const forks = new Map()
  for (const b of doc.branches) {
    record(b, ['id', 'parent', 'folder', 'variant', 'title', 'at', 'side', 'start', 'quote'])
    identifier(b.id, known)
    if (b.variant !== undefined) check(b.variant === true && b.side === 'answer' && !b.folder)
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

/** Parse a UTF-8 JSON file after checking the raw size, including whitespace.
 * @param {string} json
 */
export function parseTree(json) {
  if (typeof json !== 'string' || json.length > maxBytes || new TextEncoder().encode(json).length > maxBytes)
    throw Error('Нужен JSON до 4 МиБ.')
  return readTree(JSON.parse(json))
}

/** @param {TreeDocument} tree */
export function stringifyTree(tree) {
  return JSON.stringify(readTree(tree))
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
  const retained = turns.slice(-12)
  const quotes = retained.map((t) => turns.find((x) => x.branch === t.branch) === t)
  quotes.push(!turns.some((t) => t.branch === branch))
  return formatContext(chat, branch, question, retained, quotes)
}

/** Format an already selected path. Keep user text and quote wording on the host.
 * @param {Pick<TreeDocument,'branches'>} chat
 * @param {string} branch
 * @param {string} question
 * @param {TreeDocument['turns']} retained
 * @param {boolean[]} quotes
 * @returns {{role:'user'|'assistant',content:string}[]}
 */
export function formatContext(chat, branch, question, retained, quotes) {
  const messages = []
  function user(content, branch, first) {
    const b = first && chat.branches.find((b) => b.id === branch)
    return {
      role: 'user',
      // A comparison keeps the visual anchor but must not prime either answer.
      content: b && !b.variant ? 'Цитата из беседы для уточнения: «' + b.quote + '»\n\n' + content : content,
    }
  }
  for (const [i, t] of retained.entries())
    messages.push(user(t.question, t.branch, quotes[i]), {
      role: 'assistant',
      content: t.answer,
    })
  messages.push(user(question, branch, quotes[retained.length]))
  return messages
}

// The host owns IDs, persistence and inference. Edits return a new validated snapshot.
/** @param {string} title @param {Omit<Exchange,'branch'>} first */
export function createTree(title, first) {
  return readTree({
    format,
    title,
    turns: [{ ...first, branch: 'root' }],
    branches: [],
  })
}

/** @param {TreeDocument} tree @param {Exchange} turn */
export function appendTurn(tree, turn) {
  return readTree({ ...tree, turns: [...tree.turns, turn] })
}

/** @param {TreeDocument} tree @param {Omit<Fork,'parent'>} fork */
export function forkTree(tree, fork) {
  const parent = tree.turns.find((turn) => turn.id === fork.at)?.branch
  return readTree({
    ...tree,
    branches: [...tree.branches, { ...fork, parent }],
  })
}
