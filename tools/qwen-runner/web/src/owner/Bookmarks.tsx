import { tr } from '../i18n'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { Modal } from '../components/Modal'
import { bookmarkPath, localBookmark, readBookmark, type Bookmark } from '../../../client/links.mjs'
import type { Conversation, Target } from '../api/owner'
import type { Threads } from '../state/threads'
import type { Navigation } from './Feed'

// The temporary public site and guests have no persistent address space.
type Copy = (turn?: string, side?: Bookmark['side']) => void
export const BookmarkContext = createContext<Copy | null>(null)

export function CopyLink({
  turn,
  side,
  branch,
  action,
}: {
  turn?: string
  side?: Bookmark['side']
  branch?: boolean
  action?: Copy
}) {
  const contextualCopy = useContext(BookmarkContext)
  const copy = action ?? contextualCopy
  if (!copy || turn === 'pending' || turn === 'unsaved') return null
  const label =
    tr('Копировать ссылку на') +
    ' ' +
    (side === 'answer'
      ? tr('ответ')
      : side === 'question'
        ? tr('вопрос')
        : branch
          ? tr('ветку')
          : tr('беседу'))
  return (
    <button
      type="button"
      className="copy-link"
      aria-label={label}
      title={label}
      onClick={() => copy(turn, side)}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7L12 5M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7L12 19" />
      </svg>
    </button>
  )
}

export function useBookmarks(
  threads: Threads,
  chat: Conversation,
  open: (target: Target) => Promise<Conversation | undefined>,
  navigation: RefObject<Navigation | null>,
) {
  const { id, branch } = chat
  const [feedback, setFeedback] = useState('')
  const [manual, setManual] = useState('')
  const initialized = useRef(false)
  const previous = useRef(chat)
  useLayoutEffect(() => {
    const before = previous.current
    previous.current = chat
    // Remove a stale fragment only for a message that was actually here.
    // Opening a bad link must still go through follow() and show its warning.
    if (before.id !== id || before.branch !== branch || before.turns === chat.turns) return
    const target = readBookmark(location.search)
    if (
      target?.turn &&
      target.id === id &&
      target.branch === branch &&
      before.turns.some((turn) => turn.id === target.turn) &&
      !chat.turns.some((turn) => turn.id === target.turn)
    ) {
      history.replaceState(null, '', bookmarkPath({ id, branch }))
    }
  }, [id, branch, chat])
  useLayoutEffect(() => {
    if (!initialized.current) {
      initialized.current = true
      return
    }
    const target = readBookmark(location.search)
    if (target?.id === id && target.branch === branch) return
    const path = bookmarkPath({ id, branch })
    if (location.pathname + location.search !== path) history.pushState(null, '', path)
  }, [id, branch])

  const follow = useCallback(async () => {
    const search = location.search
    const target = readBookmark(search)
    const { chat: current, activity } = threads.snapshot()
    function restore(message: string) {
      history.replaceState(null, '', bookmarkPath(threads.snapshot().chat))
      threads.notice(message)
    }
    if (search && !target) return restore(tr('Некорректная ссылка на беседу.'))
    if (activity.length && target?.id !== current.id)
      return restore(tr('Дождитесь завершения ответа перед сменой беседы.'))
    if (!target) {
      if (current.id) threads.fresh()
      return
    }
    const data = await open({ id: target.id, branch: target.branch })
    if (location.search !== search) return
    if (!data) return restore(tr('Не удалось открыть беседу или ветку. Проверьте ссылку и доступ к истории.'))
    const { turn, side } = target
    if (!turn) return
    if (!data.turns.some((t) => t.id === turn)) return restore(tr('Этого сообщения нет в выбранной ветке.'))
    requestAnimationFrame(() => {
      if (location.search === search) navigation.current?.goTo(turn, side)
    })
  }, [threads, open, navigation])
  const onVisit = useEffectEvent(follow)
  useEffect(() => {
    history.scrollRestoration = 'manual'
    const visit = () => void onVisit()
    if (location.search) visit()
    window.addEventListener('popstate', visit)
    return () => window.removeEventListener('popstate', visit)
  }, [])
  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(''), 2300)
    return () => clearTimeout(timer)
  }, [feedback])
  const copy = useCallback<Copy>(
    async (turn, side) => {
      const path = bookmarkPath({ id, branch, turn, side })
      const url = location.origin + path
      history.replaceState(null, '', path)
      try {
        await navigator.clipboard.writeText(url)
        setFeedback(tr('Ссылка скопирована'))
      } catch {
        setManual(url)
      }
    },
    [id, branch],
  )
  const visit = useCallback(
    (link: Bookmark) => {
      const path = bookmarkPath(link)
      if (location.pathname + location.search !== path) history.pushState(null, '', path)
      void follow()
    },
    [follow],
  )
  return { copy, feedback, manual, clear: () => setManual(''), visit }
}

export function OpenBookmark({ visit, disabled }: { visit: (target: Bookmark) => void; disabled: boolean }) {
  const [open, set] = useState(false)
  const [input, change] = useState('')
  const target = localBookmark(input)
  return (
    <>
      <button
        id="openBookmark"
        aria-label={tr('Открыть по ссылке')}
        title={tr('Открыть по ссылке')}
        className="minor"
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => {
          change('')
          set(true)
        }}
      >
        <svg
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="1.8"
          aria-hidden
        >
          <path d="M10 7l3-3a5 5 0 0 1 7 7l-3 3M7 10l-3 3a5 5 0 0 0 7 7l3-3M8 16l8-8" />
        </svg>
      </button>
      {open && (
        <Modal id="openLink" title={tr('Открыть по ссылке')} close={() => set(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (!target || disabled) return
              set(false)
              visit(target)
            }}
          >
            <p>
              {tr(
                'Вставьте ссылку Kepos. Поиск идёт только в вашей истории, даже если адрес сервера изменился.',
              )}
            </p>
            <input
              data-focus
              type="text"
              aria-label={tr('Ссылка Kepos')}
              value={input}
              placeholder="http://127.0.0.1:…/?chat=…"
              onChange={(e) => change(e.target.value.trim())}
            />
            {input && !target && (
              <p role="alert">{tr('Нужна ссылка на беседу, ветку или сообщение без ключа входа.')}</p>
            )}
            <button type="submit" className="primary" disabled={!target || disabled}>
              {tr('Открыть')}
            </button>
          </form>
        </Modal>
      )}
    </>
  )
}
