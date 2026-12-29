// Read-only local adapter. The ordinary owner remains the only writer.
// A private child has its own stdio channels: a slow query cannot stall the
// agent's verifier, model slot, token stream or cancellation acknowledgements.
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createChannelHost } from './core-host.mjs'
import { CoreTransportError } from './core-wire.mjs'
import { projectGraph, withCheckedLayout } from './core-graph.mjs'
import { format, path, readTree, sharedFormat } from '../tree/document.mjs'
import { isExecution } from './turn-protocol.mjs'
import { reflectionMessages } from './reflection.mjs'

const storeBinary = fileURLToPath(new URL('../../kepos-core/target/release/kepos-store', import.meta.url))
const replyLimit = 64 * 1024 * 1024

export function checkHistoryBinary() {
  accessSync(storeBinary, constants.X_OK)
}

function ensure(ok) {
  if (!ok) throw new CoreTransportError()
}

// Independently check the selected path without requesting any other
// branch's messages. The private ownership list stays inside the host.
function checkedView({ type, chat, owners }, id, branch) {
  ensure(type === 'view' && chat?.id === id && chat.branch === branch)
  ensure(
    Array.isArray(owners) &&
      Array.isArray(chat.turns) &&
      Array.isArray(chat.branches) &&
      Array.isArray(chat.notes),
  )
  const expected = path({ branches: chat.branches, turns: owners }, branch)
  const visible = new Set(expected.map((t) => t.id))
  ensure(visible.size === expected.length && chat.turns.length === expected.length)
  ensure(
    chat.turns.every(
      (t, i) =>
        t.id === expected[i].id &&
        t.branch === expected[i].branch &&
        (t.execution === undefined || isExecution(t.execution)),
    ),
  )
  ensure(chat.notes.every((n) => visible.has(n.at)))
  return chat
}

function checkedGraph(value, id, detailed, layout) {
  const { treeShape, ...graph } = value.graph
  ensure(value.type === 'graph' && value.id === id && value.detailed === detailed)
  ensure(Array.isArray(graph?.turns) && Array.isArray(graph.branches))
  const only = (item, allowed) => Object.keys(item).every((key) => allowed.includes(key))
  ensure(only(graph, detailed ? ['title', 'turns', 'branches', 'topics'] : ['title', 'turns', 'branches']))
  ensure(graph.branches.every((b) => only(b, ['id', 'at', 'title', 'quote', 'side', 'start'])))
  const fields = ['id', 'branch', 'question', 'preview', 'notes', 'execution']
  if (detailed) fields.push('insights', 'analyzed', 'ideas')
  ensure(
    graph.turns.every(
      (t) =>
        only(t, fields) &&
        typeof t.preview === 'string' &&
        t.preview.length <= 321 &&
        (t.execution === undefined || isExecution(t.execution)),
    ),
  )
  return layout ? withCheckedLayout(graph, treeShape) : graph
}

function browse(route, data) {
  return { type: 'browse', request: { route, data } }
}

// Only values created inside this adapter go to the store. A request cannot
// provide a path, query type, SQL, a second profile or a replacement binary.
export function createHistoryReader(dir, chats, launch = spawn) {
  const { dev, ino } = chats.readStamp()
  const check = (stamp) => {
    ensure(stamp.dev === dev && stamp.ino === ino)
    return stamp.revision
  }
  const host = createChannelHost(
    (_binary, args, options) => launch(storeBinary, [...args, dev, ino], { ...options, cwd: dir }),
    (reply) =>
      ensure(reply.type === 'history_ready' && reply.schema === 1 && Object.keys(reply).length === 2),
    replyLimit,
    10000,
    15000,
  )

  // The reader is sequential. Queue requests before opening their channels
  // so large responses cannot pile up behind the first close acknowledgement.
  let pending = 0,
    stopped = false,
    tail = Promise.resolve()
  async function snapshot(query, signal, project, legacy) {
    signal?.throwIfAborted()
    ensure(!stopped && pending < 32)
    pending++
    const result = tail.then(() => readSnapshot(query, signal, project, legacy))
    function release() {
      pending--
    }
    tail = result.then(release, release)
    return result
  }
  async function readSnapshot(query, signal, project, legacy) {
    ensure(!stopped)
    signal?.throwIfAborted()
    const before = check(chats.readStamp())
    const reply = await host.withCore(signal, (request) => request({ type: 'history', query }))
    signal?.throwIfAborted()
    // A concurrent edit or deletion may finish while SQLite or the pipe is
    // busy. Use a fresh synchronous owner snapshot in that specific case.
    const changed = before !== check(chats.readStamp())
    if (reply.type === 'problem') {
      if (changed && (reply.code === 'missing' || reply.code === 'branch')) return legacy()
      if (reply.code === 'missing') throw Object.assign(Error('Беседа удалена'), { code: 'ENOENT' })
      if (reply.code === 'branch') throw Error('branch')
      // Older JSON may contain strings that cannot round-trip through Rust
      // or be larger than one safe response. Never truncate the conversation.
      if (reply.code === 'incompatible' || reply.code === 'limit') return legacy()
      throw new CoreTransportError()
    }
    ensure(reply.type === 'snapshot' && reply.value)
    return changed ? legacy() : project(reply.value)
  }
  function checkTarget(id, branch) {
    if (typeof id !== 'string' || !id || id.length > 512 || !id.isWellFormed()) throw Error('id')
    if (
      branch !== undefined &&
      (typeof branch !== 'string' || !branch || branch.length > 512 || !branch.isWellFormed())
    )
      throw Error('branch')
  }
  function index(signal, project, legacy) {
    return snapshot(
      { type: 'index' },
      signal,
      ({ type, entries, projects }) => {
        ensure(type === 'index' && Array.isArray(entries) && Array.isArray(projects))
        return project(entries, projects)
      },
      legacy,
    )
  }
  return {
    stop() {
      stopped = true
      host.stop()
    },
    ready: host.checkCore,
    async title({ id, branch = 'root', turn }, signal) {
      checkTarget(id, branch)
      checkTarget(turn)
      return snapshot(
        { type: 'title', id, branch, turn },
        signal,
        (value) => {
          ensure(value.type === 'title' && value.id === id)
          const entry = value.request
          if (entry === null) return undefined
          ensure(entry?.id === id && entry.branch === branch && entry.turn === turn)
          const { model, question, quote, answer } = entry
          ensure(
            typeof model === 'string' &&
              typeof question === 'string' &&
              question.length <= 900 &&
              typeof quote === 'string' &&
              quote.length <= 320 &&
              typeof answer === 'string' &&
              answer.length <= 420,
          )
          return {
            model,
            question,
            quote,
            answer,
            apply(raw) {
              signal?.throwIfAborted()
              return chats.saveTitle(entry, raw)
            },
          }
        },
        () => chats.titleRequest({ id, branch, turn }),
      )
    },
    async reflection(id, signal) {
      checkTarget(id)
      return snapshot(
        { type: 'reflection', id },
        signal,
        (value) => {
          const { plan, guard } = value
          ensure(value.type === 'reflection' && value.id === id && plan)
          if (plan.type === 'cached') {
            ensure(
              guard === null &&
                Array.isArray(plan.topics) &&
                plan.topics.length > 0 &&
                plan.topics.length <= 12,
            )
            return { topics: plan.topics }
          }
          const { questions, titles, hints, limit } = plan
          ensure(plan.type === 'pending' && typeof guard === 'string' && guard.length > 0)
          ensure(Array.isArray(questions) && questions.length > 0 && questions.length <= 200)
          ensure(Number.isInteger(limit) && limit > 0 && limit <= 400 && limit * questions.length <= 8000)
          ensure(questions.every((q) => typeof q === 'string' && q.length <= limit))
          ensure(Array.isArray(titles) && titles.length <= 12 && titles.every((s) => typeof s === 'string'))
          ensure(
            Array.isArray(hints) &&
              hints.length === questions.length &&
              hints.every((n) => n === null || (Number.isInteger(n) && n > 0 && n <= titles.length)),
          )
          return {
            pending: questions.length,
            messages: reflectionMessages(
              titles.map((title) => ({ title })),
              questions.map((question) => ({ question })),
              limit,
              hints,
            ),
            apply(raw) {
              signal?.throwIfAborted()
              return chats.saveReflection(id, guard, raw)
            },
          }
        },
        () => undefined,
      )
    },
    async prompt(id, branch, recall, signal, expected, question) {
      checkTarget(id, branch)
      const compose = typeof question === 'string' && question.isWellFormed()
      return snapshot(
        compose
          ? { type: 'compose', id, branch, recall, expected, question }
          : expected === undefined
            ? { type: 'prompt', id, branch, recall }
            : { type: 'guarded_prompt', id, branch, recall, expected },
        signal,
        (value) => {
          const { type, chat, selection } = value
          ensure(type === (compose ? 'composed' : 'prompt') && value.branch === branch && chat?.id === id)
          ensure(Array.isArray(chat.turns) && Array.isArray(chat.branches) && selection?.type === 'selected')
          if (compose) {
            ensure(Array.isArray(value.prepared?.messages))
            return { chat, selection, prepared: value.prepared }
          }
          return { chat, selection }
        },
        // A changed revision or an incompatible archive must use a fresh,
        // complete local snapshot before selecting the model input.
        () => undefined,
      )
    },
    sessions: (signal) =>
      snapshot(
        browse('/sessions', {}),
        signal,
        ({ type, chats: rows, projects, projectError }) => {
          ensure(type === 'sessions' && Array.isArray(rows) && Array.isArray(projects))
          ensure(projectError === undefined || projectError === true)
          return { chats: rows, projects, projectError }
        },
        () => chats.sessions(),
      ),
    list: (signal) =>
      index(
        signal,
        (entries) => entries.map(({ row }) => row),
        () => chats.list(),
      ),
    async exportTree(id, view, signal) {
      checkTarget(id)
      if (
        view &&
        (!['lines', 'crown'].includes(view.layout) || !['original', 'topics'].includes(view.structure))
      )
        throw Error('Некорректные данные дерева Kepos.')
      const selection = view ? { layout: view.layout, structure: view.structure } : undefined
      return snapshot(
        { type: 'export', id, view: selection },
        signal,
        (value) => {
          ensure(
            value.type === 'export' &&
              value.id === id &&
              value.document?.format === (selection ? sharedFormat : format),
          )
          return readTree(value.document)
        },
        () => chats.exportTree(id, selection),
      )
    },
    async graph(id, withThoughts = false, signal, layout) {
      checkTarget(id)
      const current = () => chats.graph(id, withThoughts)
      const graph = await snapshot(
        browse('/graph', { id, withThoughts }),
        signal,
        (value) => checkedGraph(value, id, withThoughts, layout === projectGraph),
        current,
      )
      // Old UTF-16 records and concurrent updates still use the host view.
      // Only those and custom projections need a separate layout pass.
      if (!layout || (layout === projectGraph && graph.treeShape)) return graph
      const revision = check(chats.readStamp())
      const result = await layout(graph, signal)
      signal?.throwIfAborted()
      ensure(!stopped)
      // Optional layout hints must never outlive a removed note or branch.
      return revision === check(chats.readStamp()) ? result : current()
    },
    async read({ id, branch = 'root' }, signal) {
      checkTarget(id, branch)
      return snapshot(
        browse('/read', { id, branch }),
        signal,
        (value) => checkedView(value, id, branch),
        () => chats.edit('/read', { id, branch }),
      )
    },
    async search(query, signal) {
      if (typeof query !== 'string' || query.length > 200) throw Error('query')
      return snapshot(
        browse('/search', { query: query.toWellFormed() }),
        signal,
        ({ type, hits }) => {
          ensure(type === 'results' && Array.isArray(hits) && hits.length <= 100)
          return hits
        },
        () => chats.search(query),
      )
    },
  }
}
