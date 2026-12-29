// Shared repository operations. Authentication, file handles and delete
// side effects stay at the transport boundary, outside this dispatcher.
import { projectGraph } from './core-graph.mjs'
import { observeJobs } from './job-monitor.mjs'
import { ProjectError } from './projects.mjs'
import { failureMessage } from './http.mjs'

const anchor = ['at', 'side', 'start', 'quote']
const ref = ['id', 'branch']
const fields = new Map([
  ['/sessions', []],
  ['/read', ref],
  ['/search', ['query']],
  ['/graph', ['id', 'withThoughts']],
  ['/branch', [...ref, ...anchor, 'question', 'variant', 'title']],
  ['/note', [...ref, ...anchor, 'parent', 'note', 'text', 'marker', 'insight']],
  ['/rename', [...ref, 'title']],
  ['/directions', [...ref, 'value']],
  ['/projects', ['action', 'name', 'id', 'chat']],
])
export const libraryRoute = (route) => fields.has(route)

export function libraryAPI(chats, reader) {
  return async (route, data, signal) => {
    switch (route) {
      case '/sessions':
        return reader ? reader.sessions(signal) : chats.sessions()
      case '/read':
        return reader ? reader.read(data, signal) : chats.edit(route, data)
      case '/graph':
        return reader
          ? reader.graph(data.id, data.withThoughts === true, signal, projectGraph)
          : chats.graph(data.id, data.withThoughts === true)
      case '/search':
        return { hits: reader ? await reader.search(data.query, signal) : chats.search(data.query) }
      case '/projects':
        return chats.project(data)
      case '/branch':
      case '/note':
      case '/rename':
      case '/directions':
        return chats.edit(route, data)
      default:
        throw Error('route')
    }
  }
}

function only(data, keys) {
  return (
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Object.keys(data).every((key) => keys.includes(key))
  )
}

// No forwarding to HTTP. Explicitly grant only the in-repository terminal's
// library operations. It cannot bind file authority or change job state.
export function terminalLibrary(api, store, models) {
  return async (input, signal) => {
    const denied = { status: 403 }
    if (!only(input, ['route', 'data'])) return denied
    const { route, data } = input
    if (route === '/jobs') {
      if (!only(data, ['action']) || data.action !== 'list') return denied
      return observeJobs(store, signal)
    }
    if (route === '/catalog') {
      if (!only(data, [])) return denied
      const menu = await models()
      return {
        jobMonitor: 1,
        queueChat: 1,
        liveChat: 1,
        replyThinking: true,
        models: menu,
        loaded: menu.filter((m) => m.resident).map((m) => (m.id.startsWith('llama:') ? 'llama' : m.id)),
      }
    }
    if (!libraryRoute(route) || !only(data, fields.get(route))) return denied
    if (route === '/projects' && !['create', 'move'].includes(data.action)) return denied
    signal.throwIfAborted()
    return api(route, data, signal)
  }
}

export async function serveLibrary(socket, raw, run) {
  const end = (body) => {
    if (socket.destroyed) return
    const bytes = JSON.stringify(body)
    const limit = 24 * 1024 * 1024 - 256
    socket.end(Buffer.byteLength(bytes) > limit ? '{"status":413}' : bytes)
  }
  const controller = new AbortController()
  socket.once('close', () => controller.abort())
  socket.setTimeout(25000)
  try {
    end(await run(JSON.parse(raw), controller.signal))
  } catch (error) {
    if (error instanceof ProjectError) return end({ error: error.message })
    if (['branch', 'stale', 'ENOENT'].includes(error.code || error.message)) return end({ status: 409 })
    end(
      ['storage', 'outcome_unknown'].includes(error.code)
        ? { error: failureMessage(error) }
        : { status: 400 },
    )
  }
}
