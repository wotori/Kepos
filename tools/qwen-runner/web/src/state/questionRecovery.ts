import type { Target } from '../api/owner'

// Only the local owner opts in. Keep submitted text in this tab, never
// attachments, model settings, tool permissions or a replayable request.
const prefix = 'kepos.unconfirmed.'
type Destination = Target & { project?: string }
function slot({ id, branch, project }: Destination) {
  return prefix + (id ? id + '/' + branch : '/' + (project ?? ''))
}

export const questionRecovery = {
  read(target: Destination) {
    try {
      const text = sessionStorage.getItem(slot(target))
      if (text && text.length <= 8000) return text
    } catch {
      // Storage is optional. The live row also holds the submitted question.
    }
  },
  save(target: Destination, question: string) {
    try {
      sessionStorage.setItem(slot(target), question)
      return true
    } catch {
      return false
    }
  },
  forget(target: Destination) {
    try {
      sessionStorage.removeItem(slot(target))
    } catch {
      // The server receipt is still valid when browser storage is disabled.
    }
  },
  prune(branches?: Set<string>) {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const name = sessionStorage.key(i)
        if (!name?.startsWith(prefix)) continue
        const destination = name.slice(prefix.length)
        if (!branches || (!destination.startsWith('/') && !branches.has(destination)))
          sessionStorage.removeItem(name)
      }
    } catch {
      // Restricted browser storage.
    }
  },
}
