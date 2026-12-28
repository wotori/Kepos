import { useEffect, useMemo, useState } from 'react'
import { InsightToggle, thoughtAt } from './selection'
import { markerOf } from '../../../kepos/markers.mjs'
import type { Anchor, Marker, Note, Project, Target, Turn } from '../api/owner'
import type { Threads } from '../state/threads'
import { actionIntent } from '../../../kepos/action-intent.mjs'
import { describe } from '../api/transport'
import { subtreeIds } from '../../../kepos/subtree.mjs'
import { ChatReflection, type ReflectionTarget } from './ChatReflection'
import { QuotedMarkdown } from '../markdown/Markdown'
import { Modal } from '../components/Modal'

export type Edit = {
  title: string
  label: string
  quote?: string
  caption?: string
  projects?: Project[]
  transfer?: () => void
  move?: () => void
  reflection?: ReflectionTarget
  descendants?: string[]
  initial?: string
  max?: number
  remove?: () => void
  question?: boolean
  comparisonDraft?: string
  compare?: (question: string, signal: AbortSignal) => Promise<void>
  waiting?: boolean
  insight?: boolean
  submit: (value: string, signal: AbortSignal, insight?: boolean) => Promise<void>
}

export function Editor({ edit, close }: { edit: Edit; close: () => void }) {
  const [value, set] = useState(edit.initial ?? '')
  const [variant, setVariant] = useState(false)
  const [insight, markInsight] = useState(edit.insight)
  const singleLine = !!edit.max && edit.max <= 100
  const [error, show] = useState('')
  const [saving, setBusy] = useState(false)
  const [reflecting, setReflecting] = useState(false)
  const busy = saving || reflecting
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  async function submit() {
    if (busy || (edit.max && !value.trim())) return
    setBusy(true)
    show('')
    try {
      if (variant && edit.compare) await edit.compare(value.trim(), controller.signal)
      else await edit.submit(value.trim(), controller.signal, insight === edit.insight ? undefined : insight)
      if (!controller.signal.aborted) close()
    } catch (error) {
      show(describe(error))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal id="action" title={edit.title} close={close}>
      {edit.quote && !variant && (
        <blockquote id="snippet">
          {edit.question ? <QuotedMarkdown text={edit.quote} /> : edit.quote}
        </blockquote>
      )}
      {insight !== undefined ? (
        <div className="note-caption">
          <label id="caption" htmlFor="value">
            {edit.caption}
          </label>
          <InsightToggle active={insight} label disabled={busy} toggle={() => markInsight(!insight)} />
        </div>
      ) : (
        <label id="caption" htmlFor="value">
          {edit.caption}
        </label>
      )}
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
      {edit.projects && (
        <select id="value" data-focus value={value} onChange={(e) => set(e.target.value)}>
          <option value="">Без проекта</option>
          {edit.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      )}
      {edit.max && (
        <textarea
          id="value"
          data-focus
          maxLength={edit.max}
          rows={singleLine ? 1 : 4}
          value={value}
          placeholder={edit.question ? 'Что хотите уточнить?' : ''}
          enterKeyHint={edit.question ? 'send' : 'enter'}
          onFocus={(event) => event.target.select()}
          onChange={(event) => set(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              (singleLine || event.metaKey || event.ctrlKey || (edit.question && !event.shiftKey))
            ) {
              event.preventDefault()
              void submit()
            }
          }}
        />
      )}
      {edit.compare && (
        <label className="variant-option">
          <input
            type="checkbox"
            checked={variant}
            disabled={busy}
            onChange={(e) => {
              const enabled = e.target.checked
              if (enabled && !value.trim() && edit.comparisonDraft) set(edit.comparisonDraft)
              setVariant(enabled)
            }}
          />
          Сравнить ответы
        </label>
      )}
      {edit.question && (
        <p id="questionHint">
          {variant
            ? 'В новую ветку уйдёт вопрос без дополнительной цитаты. В исходной он останется черновиком. Выберите там другой режим или модель и отправьте его.'
            : 'Название появится автоматически. Shift+Enter переносит строку.'}
        </p>
      )}
      {edit.reflection && (
        <ChatReflection
          {...edit.reflection}
          saving={saving}
          running={reflecting}
          setRunning={setReflecting}
        />
      )}
      {edit.transfer && (
        <button
          id="transfer"
          className="minor"
          disabled={busy}
          aria-haspopup="dialog"
          onClick={() => {
            close()
            edit.transfer?.()
          }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d="M5 16V3L1.5 6.5M5 3l3.5 3.5M15 4v13l-3.5-3.5M15 17l3.5-3.5" />
          </svg>
          Импорт и экспорт дерева
        </button>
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
        {edit.move && (
          <button id="moveProject" disabled={busy} onClick={edit.move}>
            Метка проекта…
          </button>
        )}
        <button id="cancel" data-focus={!edit.max || undefined} onClick={close}>
          Отмена
        </button>
        <button id="apply" disabled={busy || (!!edit.max && !value.trim())} onClick={submit}>
          {variant ? 'Отправить вариант ↑' : edit.label}
        </button>
      </div>
    </Modal>
  )
}

type Transfer = (text: string, mode: 'chat' | 'agent') => void

function programPicker(threads: Threads, last: Turn, transfer: Transfer) {
  if (!last.model || last.execution?.mode !== 'agent' || last.execution.outcome !== 'needs_input') return
  const intent = actionIntent(last.question)
  if (!intent || !('traceback' in intent) || !/^(?:~\/|\/).+\.py$/i.test(intent.name)) return
  const { id: turn, question } = last
  const { name } = intent
  return {
    turn,
    name,
    async open() {
      const before = threads.snapshot()
      const { id, branch } = before.chat
      if (
        before.chat.turns.at(-1)?.id !== turn ||
        last.branch !== branch ||
        before.busy ||
        before.uncertain ||
        before.file
      )
        return
      if (before.draft.trim() && before.draft !== question) {
        threads.notice('Сохраните или очистите черновик перед подключением файла.')
        return
      }
      // The native picker may stay open while the owner navigates or edits the draft.
      const current = () => {
        const now = threads.snapshot()
        return (
          now.revision === before.revision &&
          now.chat.id === id &&
          now.chat.branch === branch &&
          now.chat.turns.at(-1)?.id === turn &&
          now.draft === before.draft &&
          now.mode === before.mode &&
          !now.file &&
          !now.busy &&
          !now.uncertain
        )
      }
      try {
        const { file } = await threads.api.call('/files', { action: 'chooseProgram', id, branch, turn })
        if (!current()) return
        if (!file?.managed || file.name !== name || !file.version || file.source !== null)
          throw Error('Не удалось подключить выбранный файл.')
        threads.attach(file)
        transfer(question, 'agent')
      } catch (error) {
        if (current()) threads.notice(describe(error))
      }
    },
  }
}

export type Actions = ReturnType<typeof useActions>
export function useActions(
  threads: Threads,
  show: (edit: Edit) => void,
  notes: (open: boolean) => void,
  model: string,
  allowMultiple: boolean,
  onTransfer?: Transfer,
  last?: Turn,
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
          (chat.topicSizes?.length
            ? chat.questions - questions < 2
              ? 'Для разбора нужно хотя бы два вопроса. Сохранённые темы исчезнут. '
              : 'Темы и метки, созданные по удалённым вопросам, исчезнут. '
            : '') +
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
    function project(item?: Project, created?: (id: string) => void) {
      show({
        title: item ? 'Настройки проекта' : 'Новый проект',
        caption: 'Название проекта',
        initial: item?.name,
        max: 80,
        label: item ? 'Сохранить' : 'Создать',
        submit: async (name) => {
          const saved = await threads.changeProject(
            item ? { action: 'rename', id: item.id, name } : { action: 'create', name },
          )
          if (saved) created?.(saved.id)
        },
        remove: item
          ? () =>
              show({
                title: 'Удалить проект?',
                quote: item.name,
                caption: 'Все беседы и их ветки сохранятся в истории без проекта.',
                label: 'Удалить проект',
                submit: async () => {
                  await threads.changeProject({ action: 'remove', id: item.id })
                },
              })
          : undefined,
      })
    }
    function manage(target: Target, title: string, transfer: () => void) {
      const root = target.branch === 'root'
      const { projects, chats } = threads.snapshot()
      const folder = chats.find((c) => c.id === target.id)?.project
      show({
        title: root ? 'Настройки беседы' : 'Название ветки',
        transfer: root ? transfer : undefined,
        reflection: root ? { id: target.id, threads, model, allowMultiple } : undefined,
        move:
          root && projects.length
            ? () =>
                show({
                  title: 'Метка проекта',
                  quote: title,
                  caption: 'Метка для беседы и всех её веток. Чат останется в общей истории.',
                  projects,
                  initial: projects.some((p) => p.id === folder) ? folder : '',
                  label: 'Сохранить',
                  submit: async (id) => {
                    await threads.changeProject({ action: 'move', id, chat: target.id })
                  },
                })
            : undefined,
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
    function removeTurn(turn: string) {
      const { chat, chats, activity } = threads.snapshot()
      const { id, branch, turns, branches } = chat
      const item = turns.find((t) => t.id === turn)
      if (!item || !id) return
      if (activity.length) return threads.notice('Дождитесь завершения ответа.')
      if (item.branch !== branch) {
        const origin = branches.find((b) => b.id === item.branch)?.title ?? 'Основная беседа'
        return threads.notice('Чтобы удалить этот вопрос, откройте исходную ветку «' + origin + '».')
      }
      const fork = branches.find((b) => b.at === turn)
      if (fork) {
        return threads.notice(
          'От этого вопроса отходит ветка «' +
            fork.title +
            '». Пока от него растут ветки, удалить пару нельзя.',
        )
      }
      const linked = chat.notes.filter((n) => n.at === turn).map((n) => n.id)
      const last = branch === 'root' && turns.length === 1 && branches.length === 0
      const emptyBranch = branch !== 'root' && !turns.some((t) => t.branch === branch && t.id !== turn)
      const reflected = chats.find((c) => c.id === id)?.topicSizes?.length
      const effect = last
        ? 'Это единственный вопрос. Беседа будет удалена целиком.'
        : emptyBranch
          ? 'Ветка сохранится. Вы сможете задать в ней новый вопрос.'
          : 'Остальная переписка, включая последующие ответы, сохранится.'
      show({
        title: 'Удалить вопрос и ответ?',
        quote: item.question.length > 180 ? item.question.slice(0, 180) + '…' : item.question,
        caption:
          effect +
          (linked.length
            ? ' Связанные заметки и выделения (' + linked.length + ') тоже будут удалены.'
            : '') +
          (reflected ? ' Темы, основанные на этом вопросе, придётся извлечь заново.' : '') +
          ' Отменить удаление нельзя.',
        label: last ? 'Удалить беседу' : 'Удалить',
        submit: () => threads.deleteTurn({ id, branch }, turn, linked, last),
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
        insight: !!edit?.insight,
        remove: edit ? () => removeNote(edit) : undefined,
        submit: async (text, _signal, insight) => {
          await source.note(text, edit, reply?.id, undefined, insight)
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
        comparisonDraft: source.canCompare ? threads.snapshot().draft : undefined,
        compare: source.canCompare
          ? (question, signal) => source.fork(question, { model, allowMultiple }, signal, true)
          : undefined,
        submit: (question, signal) => source.fork(question, { model, allowMultiple }, signal),
      })
    }
    function remember(anchor: Anchor, marker: Exclude<Marker, 'note'> = 'blue', insight?: boolean) {
      const source = selection(anchor)
      if (!source) return
      const { chat } = threads.snapshot()
      const prior = thoughtAt(chat.notes, anchor)
      if (prior && markerOf(prior) === marker) {
        threads.notice('Эта мысль уже есть на карте.')
        return
      }
      void source.note(prior?.text ?? anchor.quote, prior, undefined, marker, insight).then(
        () => {
          if (threads.snapshot().chat.id === chat.id && threads.snapshot().chat.branch === chat.branch)
            threads.notice(
              anchor.at === 'pending'
                ? (insight ? 'Инсайт' : 'Мысль') + ' появится на карте после сохранения ответа.'
                : insight
                  ? 'Инсайт отмечен в чате и на дереве.'
                  : prior
                    ? 'Цвет мысли изменён.'
                    : 'Мысль выделена в тексте и добавлена на дерево.',
            )
        },
        (error) => threads.notice(describe(error)),
      )
    }
    function toggleInsight(note: Note) {
      getSelection()?.removeAllRanges()
      void threads.setInsight(note.id, !note.insight).catch((error) => threads.notice(describe(error)))
    }
    function toggleUnderline(note: Note) {
      getSelection()?.removeAllRanges()
      void threads
        .setUnderline(note.id, note.underline === false)
        .catch((error) => threads.notice(describe(error)))
    }
    function removeThought(note: Note) {
      getSelection()?.removeAllRanges()
      show({
        title: 'Удалить мысль?',
        quote: note.quote,
        caption: 'Выделение, лист на дереве и ответы на эту мысль будут удалены. Текст беседы останется.',
        label: 'Удалить мысль',
        submit: () => threads.deleteNote(note.id),
      })
    }
    function removeNote(note: Note) {
      if (!note.parent && markerOf(note) !== 'note') return removeThought(note)
      show({
        title: note.parent ? 'Удалить ответ?' : 'Удалить заметку?',
        quote: note.text,
        caption: 'Вложенные ответы тоже будут удалены. Текст беседы останется.',
        label: 'Удалить навсегда',
        submit: () => threads.deleteNote(note.id),
      })
    }
    return {
      onTransfer,
      program: onTransfer && last ? programPicker(threads, last, onTransfer) : undefined,
      manage,
      project,
      prune,
      removeTurn,
      annotate,
      fork,
      remember,
      toggleUnderline,
      toggleInsight,
      removeThought,
      removeNote,
    }
  }, [threads, show, notes, model, allowMultiple, onTransfer, last])
}
