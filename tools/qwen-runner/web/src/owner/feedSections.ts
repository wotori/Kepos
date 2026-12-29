import { tr } from '../i18n'
import type { Conversation, Turn } from '../api/owner'

export type FeedSection = {
  id: string
  title: string
  fork?: Conversation['branches'][number]
  level: number
  start: number
  end: number
}

// The server returns the exact path of the quotation. Count its transitions,
// not sidebar folders (which may contain a fork of an inherited message).
export function feedSections(chat: Conversation, turns: Turn[]) {
  const sections: FeedSection[] = []
  const byBranch = new Map<string, FeedSection>()
  const branches = new Map(chat.branches.map((b) => [b.id, b]))
  function add(id: string, start: number) {
    const fork = branches.get(id)
    const section = {
      id,
      fork,
      title: fork?.title ?? tr('Основная беседа'),
      level: sections.length,
      start,
      end: start,
    }
    sections.push(section)
    byBranch.set(id, section)
    return section
  }
  for (const [i, turn] of turns.entries()) {
    const section = byBranch.get(turn.branch) ?? add(turn.branch, i)
    section.end = i + 1
  }
  if (chat.branch !== 'root' && !byBranch.has(chat.branch)) add(chat.branch, turns.length)
  return { sections, byBranch }
}
