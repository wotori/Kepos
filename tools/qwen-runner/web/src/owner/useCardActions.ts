import { useSyncExternalStore } from 'react'
import type { ArtCard } from '../api/owner'
import type { Threads } from '../state/threads'
import { cardText, discussCard } from './ArtBox'
import type { Actions } from './Editor'

export function useCardActions(
  threads: Threads,
  fork: Actions['fork'],
  report: (message: string) => void,
  pause: () => void,
  leave: () => void,
) {
  const { chat, mode, busy, pending } = useSyncExternalStore(threads.subscribe, threads.snapshot)
  const last = chat.turns.at(-1)
  const canFork =
    mode === 'chat' &&
    !busy &&
    !pending &&
    chat.id &&
    last &&
    last.branch === chat.branch &&
    last.id !== 'unsaved' &&
    last.answer.trim()
  function discuss(card?: ArtCard) {
    if (!card) return
    pause()
    discussCard(threads, card, report, leave)
  }
  function branch(card?: ArtCard) {
    if (!card || !canFork || !last) return
    const quote = last.answer.trim().slice(0, 500)
    fork(
      { at: last.id, side: 'answer', start: last.answer.length - last.answer.trimStart().length, quote },
      undefined,
      cardText(card),
    )
    leave()
  }
  return { discuss, branch, canFork, chatTitle: chat.title }
}
