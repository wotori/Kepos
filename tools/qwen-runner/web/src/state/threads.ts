import type { Anchor, Conversation, Note, OwnerApi, Summary, Target, Turn } from '../api/owner'
import { describe, readAnswer } from '../api/transport'
import { Answer } from './answer'

export const empty = (): Conversation => ({ id: '', branch: 'root', turns: [], branches: [], notes: [] })
const key = ({ id, branch }: Target) => id + '/' + branch
type Temporary = Anchor & { text: string; waiting: boolean }
type Saved = { id: string; turn: string }
export type Pending = Turn & { stream?: Answer }
export type ThreadState = {
  chats: Summary[]
  chat: Conversation
  draft: string
  notice: string
  pending?: Pending
  busy: boolean
  focus: number
  revision: number
  temporary: Temporary[]
}
type SendOptions = { model: string; allowMultiple: boolean }

// A per-tab store. API calls own data, React owns presentation, and a stream
// publishes token updates separately from the history and composer snapshots.
export class Threads {
  private state: ThreadState = {
    chats: [],
    chat: empty(),
    draft: '',
    notice: '',
    busy: false,
    revision: 0,
    focus: 1,
    temporary: [],
  }
  private listeners = new Set<() => void>()
  private drafts = new Map<string, string>()
  private reading = 0
  private listing = 0
  private controller?: AbortController
  private inflight?: Promise<Saved | undefined>

  constructor(
    readonly api: OwnerApi,
    private onFailure: (error: unknown) => void = () => {},
  ) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.state
  private update(patch: Partial<ThreadState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }
  notice = (notice: string) => this.update({ notice })
  type = (draft: string) => this.update({ draft })
  prefill = (draft: string) => this.update({ draft, focus: this.state.focus + 1 })
  private target(): Target {
    const { id, branch } = this.state.chat
    return { id, branch }
  }
  private show(chat: Conversation, focus = false) {
    this.reading++
    const prior = key(this.state.chat)
    if (this.state.chat.id && this.state.draft) this.drafts.set(prior, this.state.draft)
    else this.drafts.delete(prior)
    this.update({
      chat,
      notice: '',
      draft: this.drafts.get(key(chat)) ?? '',
      pending: undefined,
      temporary: [],
      revision: this.state.revision + 1,
      focus: focus ? this.state.focus + 1 : this.state.focus,
    })
  }
  fresh = () => {
    if (!this.state.busy) this.show(empty(), true)
  }
  async open(target: Target) {
    if (this.state.busy) return
    const version = ++this.reading
    try {
      const data = await this.api.call('/read', target)
      if (version !== this.reading) return
      this.show(data)
      return data
    } catch (error) {
      if (version === this.reading) this.notice(describe(error))
    }
  }
  refresh = async () => {
    const version = ++this.listing
    try {
      const { chats } = await this.api.call('/sessions')
      if (version !== this.listing) return
      const keys = new Set<string>()
      for (const chat of chats) {
        keys.add(chat.id + '/root')
        for (const branch of chat.branches) keys.add(chat.id + '/' + branch.id)
      }
      for (const draft of this.drafts.keys()) if (!keys.has(draft)) this.drafts.delete(draft)
      const active = this.state.chat
      if (!this.state.busy && active.id && !keys.has(key(active))) {
        this.fresh()
        this.drafts.delete(key(active))
        this.notice('Эта беседа или ветка удалена.')
      }
      this.update({ chats })
    } catch (error) {
      if (version === this.listing) this.notice(describe(error))
    }
  }
  async rename(target: Target, title: string) {
    const data = await this.api.call('/rename', { ...target, title })
    if (this.state.chat.id === target.id)
      this.update({ chat: { ...this.state.chat, branches: data.branches, title: data.title } })
    await this.refresh()
  }
  async remove(target: Target) {
    const result = await this.api.call('/delete', { ...target, confirm: true })
    const { chat } = this.state
    if (chat.id === target.id) {
      if ('deleted' in result) this.fresh()
      else if (chat.branch !== 'root' && !result.branches.some((b) => b.id === chat.branch)) this.show(result)
      else this.update({ chat: { ...chat, branches: result.branches } })
    }
    for (const code of this.drafts.keys()) {
      const [id, branch] = code.split('/')
      if (
        id === target.id &&
        ('deleted' in result || (branch !== 'root' && !result.branches.some((b) => b.id === branch)))
      )
        this.drafts.delete(code)
    }
    await this.refresh()
  }
  async deleteNote(note: string) {
    const target = this.target()
    const result = await this.api.call('/delete', { ...target, note, confirm: true })
    if (!('deleted' in result) && key(this.state.chat) === key(target))
      this.update({ chat: { ...this.state.chat, notes: result.notes } })
  }

  // Bind an editor to the exact turn it was opened on. Its answer may finish
  // before the user clicks Save, while waiting for a fork, or after a stop.
  capture({ at, side, start, quote }: Anchor, forkTarget?: Target) {
    const anchor = { at, side, start, quote }
    const pending = this.inflight
    const resolve = async () => {
      if (pending) {
        const saved = await pending
        if (at === 'pending') {
          if (!saved) throw Error('Ответ не сохранён. Скопируйте текст перед закрытием.')
          return { ...anchor, at: saved.turn }
        }
      }
      return anchor
    }
    return {
      fork: async (question: string, options: SendOptions, signal: AbortSignal) => {
        const source = await resolve()
        if (signal.aborted) return
        const data = await this.api.call('/branch', { ...(forkTarget ?? this.target()), ...source, question })
        if (signal.aborted) {
          await this.refresh()
          return
        }
        this.show(data)
        this.prefill(question)
        void this.refresh()
        void this.send(options)
      },
      note: async (text: string, edit?: Pick<Note, 'id'>, parent?: string) => {
        if (at === 'pending' && pending && pending === this.inflight && this.state.pending?.stream) {
          this.update({ temporary: [...this.state.temporary, { ...anchor, text, waiting: true }] })
          return
        }
        const source = at === 'pending' ? await resolve() : anchor
        await this.saveNote(source, text, edit?.id, parent)
      },
    }
  }
  discard = (item: Temporary) => this.update({ temporary: this.state.temporary.filter((n) => n !== item) })
  private async saveNote(anchor: Anchor, text: string, note?: string, parent?: string) {
    const target = this.target()
    const result = await this.api.call('/note', { ...target, ...anchor, note, parent, text })
    if (key(this.state.chat) === key(target))
      this.update({ chat: { ...this.state.chat, notes: result.notes } })
  }
  private async settle(saved?: Saved) {
    for (const item of this.state.temporary) {
      if (!item.waiting || !this.state.temporary.includes(item)) continue
      if (saved) {
        try {
          const { quote, side, start, text } = item
          await this.saveNote({ at: saved.turn, quote, side, start }, text)
          this.discard(item)
          continue
        } catch {
          this.notice('Не удалось сохранить заметку. Откройте «Заметки» и скопируйте текст.')
        }
      }
      this.update({ temporary: this.state.temporary.map((n) => (n === item ? { ...n, waiting: false } : n)) })
    }
  }
  private async suggest(target: Target, turn: string) {
    try {
      const { title } = await this.api.call('/title', { ...target, turn })
      if (!title) return
      await this.refresh()
      const { chat, chats } = this.state
      const summary = chats.find((c) => c.id === target.id)?.branches.find((b) => b.id === target.branch)
      if (summary && chat.id === target.id)
        this.update({
          chat: {
            ...chat,
            branches: chat.branches.map((b) => (b.id === target.branch ? { ...b, title: summary.title } : b)),
          },
        })
    } catch {
      /* Keep the server's immediate title if generation is unavailable. */
    }
  }
  stop = () => this.controller?.abort()
  send(options: SendOptions) {
    const question = this.state.draft.trim()
    if (!question || this.state.busy) return
    if (!options.model) {
      this.notice('Сначала выберите локальную модель.')
      return
    }
    this.reading++
    this.controller = new AbortController()
    this.inflight = this.run(question, options, this.controller.signal)
    return this.inflight
  }
  private async run(question: string, options: SendOptions, signal: AbortSignal) {
    const target = this.target()
    const stream = new Answer()
    let saved: Saved | undefined
    this.update({ busy: true, notice: 'Проверяю модель…', pending: undefined })
    try {
      const response = await this.api.send({ ...target, ...options, question }, signal)
      const pending = {
        id: 'pending',
        question,
        branch: target.branch,
        answer: '',
        model: options.model,
        stream,
      }
      const draft = this.state.draft.trim() === question ? '' : this.state.draft
      this.update({ pending, draft, notice: 'Модель готовит ответ…' })
      const result = await readAnswer(response, (text) => {
        if (!stream.snapshot()) this.notice('')
        stream.append(text)
      })
      if (!result.saved.turn) throw Error('Ответ прерван.')
      saved = { id: result.saved.id, turn: result.saved.turn }
      const { chat } = this.state
      const turn: Turn = {
        question,
        model: options.model,
        branch: target.branch,
        id: saved.turn,
        answer: result.answer,
      }
      this.listing++
      this.update({ chat: { ...chat, id: saved.id, turns: [...chat.turns, turn] }, pending: undefined })
      void this.refresh()
      if (!chat.turns.some((t) => t.branch === turn.branch)) void this.suggest(this.target(), turn.id)
    } catch (error) {
      const pending = this.state.pending
      this.update({
        notice: signal.aborted ? 'Генерация остановлена.' : describe(error),
        draft: this.state.draft || question,
        pending: pending
          ? { ...pending, id: 'unsaved', stream: undefined, answer: stream.snapshot() + ' [не сохранено]' }
          : undefined,
      })
      this.onFailure(error)
    } finally {
      stream.finish()
      await this.settle(saved)
      this.controller = undefined
      this.inflight = undefined
      this.update({ busy: false })
    }
    return saved
  }
}
