import { conversations } from './conversations.mjs'

// The callback always runs synchronously on a consistent snapshot. Reads
// return synchronously. An IndexedDB write resolves after its commit.
// Inference runs outside a transaction. The delayed result starts a new
// transaction so the domain can re-read state and reject stale work.
export function conversationRepository(storage, uuid) {
  const service = conversations(storage, uuid)
  const run = storage.transaction
  const wrap =
    (method, write) =>
    (...args) =>
      run(write, () => method(...args))
  const job =
    (prepare, commit) =>
    (...args) => {
      const request = run(false, () => prepare(...args))
      if (!request?.[commit]) return request
      if (commit === 'finish' && storage.tasks) {
        return {
          ...request,
          finish: (answer, energy, execution, requestId) =>
            run(true, () => {
              const saved = request.finish(answer, energy, execution)
              storage.tasks.commit(requestId, saved, request.destination.branch)
              return saved
            }),
        }
      }
      return { ...request, [commit]: wrap(request[commit], true) }
    }
  return {
    list: wrap(service.list, false),
    sessions: wrap(service.sessions, false),
    graph: wrap(service.graph, false),
    exportTree: wrap(service.exportTree, false),
    importTree: storage.importTree
      ? wrap((input) => storage.importTree(input, uuid, service.importTree), true)
      : wrap(service.importTree, true),
    saveTemporary: wrap(service.saveTemporary, true),
    project: wrap(service.project, true),
    edit: (route, data) => run(route !== '/read', () => service.edit(route, data)),
    begin: job(service.begin, 'finish'),
    prepareTurn: job(service.prepareTurn, 'finish'),
    titleRequest: job(service.titleRequest, 'apply'),
    saveTitle: storage.saveTitle,
    reflectionRequest: job(service.reflectionRequest, 'apply'),
    prepareReflection: job(service.prepareReflection, 'apply'),
    saveReflection: storage.saveReflection,
    ideaRequest: storage.ideaRequest ?? job(service.ideaRequest, 'apply'),
  }
}
