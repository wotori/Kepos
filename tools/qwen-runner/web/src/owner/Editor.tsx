import { useEffect, useMemo, useState } from 'react'
import type { Anchor, Note, Target } from '../api/owner'
import type { Threads } from '../state/threads'
import { describe } from '../api/transport'
import { subtreeIds } from '../../../kepos/subtree.mjs'
import { Modal } from '../components/Modal'

export type Edit = {
  title: string
  label: string
  quote?: string
  caption?: string
  descendants?: string[]
  initial?: string
  max?: number
  remove?: () => void
  question?: boolean
  waiting?: boolean
  submit: (value: string, signal: AbortSignal) => Promise<void>
}

export function Editor({ edit, close }: { edit: Edit; close: () => void }) {
  const [value, set] = useState(edit.initial ?? '')
  const [error, show] = useState('')
  const [busy, setBusy] = useState(false)
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  async function submit() {
    if (busy || (edit.max && !value.trim())) return
    setBusy(true)
    show('')
    try {
      await edit.submit(value.trim(), controller.signal)
      if (!controller.signal.aborted) close()
    } catch (error) {
      show(describe(error))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal id="action" title={edit.title} close={close}>
      {edit.quote && <blockquote id="snippet">{edit.quote}</blockquote>}
      <label id="caption" htmlFor="value">
        {edit.caption}
      </label>
      {!!edit.descendants?.length && (
        <details className="cut-branches">
          <summary>Вложенные ветки · {edit.descendants.length}</summary>
          <ul>
            {edit.descendants.map((title, i) => (
              <li key={i}>{title}</li>
            ))}
          </ul>
        </details>
      )}
      {edit.max && (
        <textarea
          id="value"
          data-focus
          maxLength={edit.max}
          rows={edit.max === 100 ? 1 : 4}
          value={value}
          placeholder={edit.question ? 'Что хотите уточнить?' : ''}
          enterKeyHint={edit.question ? 'send' : 'enter'}
          onFocus={(event) => event.target.select()}
          onChange={(event) => set(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              (edit.max === 100 || event.metaKey || event.ctrlKey || (edit.question && !event.shiftKey))
            ) {
              event.preventDefault()
              void submit()
            }
          }}
        />
      )}
      {edit.question && (
        <p id="questionHint">Название появится автоматически. Shift+Enter переносит строку.</p>
      )}
      <p id="feedback" role="status">
        {error || (busy && edit.waiting ? 'Отправлю после окончания ответа…' : '')}
      </p>
      <div className="actions">
        {edit.remove && (
          <button id="remove" disabled={busy} onClick={edit.remove}>
            Удалить
          </button>
        )}
        <button id="cancel" data-focus={!edit.max || undefined} onClick={close}>
          Отмена
        </button>
        <button id="apply" disabled={busy || (!!edit.max && !value.trim())} onClick={submit}>
          {edit.label}
        </button>
      </div>
    </Modal>
  )
}

export type Actions = ReturnType<typeof useActions>
export function useActions(
  threads: Threads,
  show: (edit: Edit) => void,
  notes: (open: boolean) => void,
  model: string,
  allowMultiple: boolean,
) {
  return useMemo(() => {
    function prune(target: Target, after?: (parent: Target) => void) {
      const { id, branch } = target
      const chat = threads.snapshot().chats.find((c) => c.id === id)
      const item = chat?.branches.find((b) => b.id === branch)
      if (!chat || !item || branch === 'root') {
        void threads.refresh()
        return
      }
      const ids = subtreeIds(chat.branches, branch)
      const rows = chat.branches.filter((b) => ids.has(b.id))
      const questions = rows.reduce((n, b) => n + b.questions, 0)
      show({
        title: 'Срезать ветку?',
        quote: item.title,
        caption:
          'Будут удалены вопросы и ответы (' +
          questions +
          '), заметки на них и все вложенные ветки. ' +
          (chat.topicSizes?.length ? 'Разбор по темам сбросится. ' : '') +
          'Основная беседа сохранится. Отменить удаление нельзя.',
        descendants: rows.filter((b) => b.id !== branch).map((b) => b.title),
        label: 'Удалить навсегда',
        submit: async () => {
          try {
            await threads.remove(target, { branches: [...ids], questions })
          } catch (error) {
            await threads.refresh()
            throw error
          }
          after?.({ id, branch: item.folder ?? item.parent })
        },
      })
    }
    function manage(target: Target, title: string) {
      const root = target.branch === 'root'
      show({
        title: root ? 'Название беседы' : 'Название ветки',
        initial: title,
        caption: 'Название',
        max: 100,
        label: 'Сохранить',
        submit: (value) => threads.rename(target, value),
        remove: () => {
          if (!root) return prune(target)
          show({
            title: 'Удалить всю беседу?',
            quote: title,
            caption: 'Беседа, все сообщения, ветки и заметки будут удалены. Отменить нельзя.',
            label: 'Удалить навсегда',
            submit: () => threads.remove(target),
          })
        },
      })
    }
    function selection(anchor: Anchor, target?: Target) {
      getSelection()?.removeAllRanges()
      if (anchor.quote) return threads.capture(anchor, target)
      threads.notice('Выберите уже появившийся фрагмент.')
    }
    function annotate(anchor: Anchor, mode?: 'edit' | 'reply') {
      const source = selection(anchor)
      if (!source) return
      const edit = mode === 'edit' && 'id' in anchor ? (anchor as Note) : undefined
      const reply = mode === 'reply' && 'id' in anchor ? (anchor as Note) : undefined
      show({
        title: edit ? 'Изменить заметку' : reply ? 'Ответ на заметку' : 'Новая заметка',
        quote: anchor.quote,
        caption: 'Только для вас',
        max: 4000,
        initial: edit?.text,
        label: 'Сохранить',
        remove: edit
          ? () =>
              show({
                title: 'Удалить заметку и ответы?',
                quote: edit.text,
                label: 'Удалить навсегда',
                submit: () => threads.deleteNote(edit.id),
              })
          : undefined,
        submit: async (text) => {
          await source.note(text, edit, reply?.id)
          notes(true)
        },
      })
    }
    function fork(anchor: Anchor, target?: Target) {
      const source = selection(anchor, target)
      if (!source) return
      show({
        title: 'Новая ветка',
        caption: 'Первый вопрос в ветке',
        max: 8000,
        question: true,
        quote: anchor.quote,
        waiting: threads.snapshot().busy,
        label: 'Создать и отправить ↑',
        submit: (question, signal) => source.fork(question, { model, allowMultiple }, signal),
      })
    }
    function remember(anchor: Anchor) {
      const source = selection(anchor)
      if (!source) return
      const { chat } = threads.snapshot()
      if (
        chat.notes.some(
          (n) =>
            n.at === anchor.at &&
            n.side === anchor.side &&
            n.start === anchor.start &&
            n.quote === anchor.quote &&
            !n.parent,
        )
      ) {
        threads.notice('Эта мысль уже есть на карте.')
        return
      }
      void source.note(anchor.quote).then(
        () => {
          if (threads.snapshot().chat.id === chat.id && threads.snapshot().chat.branch === chat.branch)
            threads.notice(
              anchor.at === 'pending'
                ? 'Мысль появится на карте после сохранения ответа.'
                : 'Мысль сохранена в заметках и на карте.',
            )
        },
        (error) => threads.notice(describe(error)),
      )
    }
    return { manage, prune, annotate, fork, remember }
  }, [threads, show, notes, model, allowMultiple])
}
