import type { Target } from '../api/owner'

// Only the local owner opts in. Keep submitted text in this tab, never
// attachments, model settings, tool permissions or a replayable request.
const prefix = 'kepos.unconfirmed.'
const receipt = 'kepos.receipt.'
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
  requestId(target: Destination) {
    try {
      return sessionStorage.getItem(receipt + slot(target)) ?? undefined
    } catch {
      return undefined
    }
  },
  save(target: Destination, question: string, requestId?: string) {
    try {
      sessionStorage.removeItem(receipt + slot(target))
      sessionStorage.setItem(slot(target), question)
      if (requestId) sessionStorage.setItem(receipt + slot(target), requestId)
      return true
    } catch {
      return false
    }
  },
  forget(target: Destination) {
    try {
      sessionStorage.removeItem(slot(target))
      sessionStorage.removeItem(receipt + slot(target))
    } catch {
      // The server receipt is still valid when browser storage is disabled.
    }
  },
  prune(branches?: Set<string>) {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const name = sessionStorage.key(i)
        const key = name?.startsWith(receipt) ? name.slice(receipt.length) : name
        if (!name || !key?.startsWith(prefix)) continue
        const destination = key.slice(prefix.length)
        if (!branches || (!destination.startsWith('/') && !branches.has(destination)))
          sessionStorage.removeItem(name)
      }
    } catch {
      // Restricted browser storage.
    }
  },
}
