import { markdownParts } from '../markdown/parser'
import type { PowerMode } from './energy'
import type { ReplyLength } from '../../../kepos/prompt.mjs'
import type {
  AgentSettings,
  Anchor,
  BranchCut,
  Conversation,
  Marker,
  Note,
  OwnerApi,
  Project,
  ProjectChange,
  Summary,
  Target,
  Turn,
  WorkingFile,
} from '../api/owner'
import { describe, readAnswer, RequestError } from '../api/transport'
import type { MapView } from './graph'
import { Answer, type Trace } from './answer'

export const empty = (): Conversation => ({ id: '', branch: 'root', turns: [], branches: [], notes: [] })
const key = ({ id, branch }: Target) => id + '/' + branch
// Persist only a receipt ID in this tab. The local server resolves the
// command and file version, and only for a turn belonging to this branch.
function fileTurn(target: Target, value?: string | null) {
  if (!target.id) return
  const storageKey = 'kepos.fileTurn.' + key(target)
  try {
    if (value === undefined) return sessionStorage.getItem(storageKey) ?? undefined
    if (value) sessionStorage.setItem(storageKey, value)
    else sessionStorage.removeItem(storageKey)
  } catch {
    // Storage may be disabled. In-memory attachments still work.
  }
}
type Temporary = Anchor & { insight?: boolean; marker?: Marker; text: string; waiting: boolean }
type Saved = { id: string; turn: string }
export type Pending = Turn & { stream?: Answer; trace?: Trace; rowKey?: string }
export type ThreadState = {
  chats: Summary[]
  projects: Project[]
  chat: Conversation
  draft: string
  power: PowerMode
  replyLength: ReplyLength
  notice: string
  file?: WorkingFile
  pending?: Pending
  busy: boolean
  // First branch is generating, the others are waiting for the same model slot.
  activity: string[]
  paused?: Job[]
  autoIdeas: boolean
  ideaRevision: number
  analyzing: boolean
  focus: number
  revision: number
  temporary: Temporary[]
}
type SendOptions = { power?: PowerMode; model: string; allowMultiple: boolean }

type Local = Pick<ThreadState, 'draft' | 'pending' | 'file' | 'temporary' | 'notice' | 'paused'>
type Job = {
  id: number
  target: Target
  question: string
  first: boolean
  project?: string
  file?: Pick<WorkingFile, 'name' | 'version' | 'managed'>
  options: SendOptions & { agent?: AgentSettings }
  replyLength: ReplyLength
  controller: AbortController
  done: Promise<Saved | undefined>
  resolve: (saved?: Saved) => void
}

// A per-tab store. API calls own data, React owns presentation, and a stream
// publishes token updates separately from the history and composer snapshots.
export class Threads {
  private state: ThreadState = {
    chats: [],
    projects: [],
    chat: empty(),
    draft: '',
    power: 'standard',
    replyLength: 'auto',
    notice: '',
    busy: false,
    activity: [],
    autoIdeas: false,
    ideaRevision: 0,
    analyzing: false,
    revision: 0,
    focus: 1,
    temporary: [],
  }
  private listeners = new Set<() => void>()
  readonly mapViews = new Map<string, MapView>()
  // Per tab, outside the conversation data. Keep recent traces across navigation
  // and discard them when their source branch disappears.
  private traces = new Map<string, { source: string; trace: Trace }>()
  traceFor = (id: string, turn: string) => this.traces.get(id + '/' + turn)?.trace
  private remember(saved: Saved, branch: string, trace?: Trace) {
    if (!trace) return
    this.traces.set(saved.id + '/' + saved.turn, { source: key({ id: saved.id, branch }), trace })
    if (this.traces.size > 64) this.traces.delete(this.traces.keys().next().value!)
  }
  private inactive = new Map<string, Local>()
  private newDrafts = new Map<string, Pick<Local, 'draft' | 'paused'>>()
  private jobs: Job[] = []
  private jobSequence = 0
  private deletingTurn = false
  private rowSequence = 0
  private analysis?: AbortController
  private writes = 0
  private reading = 0
  private listing = 0

  constructor(
    readonly api: OwnerApi,
    private onFailure: (error: unknown) => void = () => {},
    private readonly agent?: () => AgentSettings,
  ) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.state
  private update(patch: Partial<ThreadState>) {
    const chat = patch.chat ?? this.state.chat
    this.state = {
      ...this.state,
      ...patch,
      busy: this.jobs.some((j) => key(j.target) === key(chat)),
      activity: [...new Set(this.jobs.map((j) => j.target.branch))],
    }
    for (const listener of this.listeners) listener()
  }
  notice = (notice: string) => this.update({ notice })
  setPower = (power: PowerMode) => this.update({ power })
  setReplyLength = (replyLength: ReplyLength) => this.update({ replyLength })
  attach = (file?: WorkingFile) => {
    fileTurn(this.target(), null)
    this.update({ file, notice: '', focus: this.state.focus + 1 })
  }
  type = (draft: string) => this.update({ draft })
  prefill = (draft: string) => this.update({ draft, focus: this.state.focus + 1 })
  private target(): Target {
    const { id, branch } = this.state.chat
    return { id, branch }
  }
  private local(target: Target): Local | undefined {
    return key(this.state.chat) === key(target) ? this.state : this.inactive.get(key(target))
  }
  private patch(target: Target, change: Partial<Local>) {
    if (key(this.state.chat) === key(target)) this.update(change)
    else {
      const local = this.inactive.get(key(target))
      if (local) this.inactive.set(key(target), { ...local, ...change })
    }
  }
  private show(chat: Conversation, focus = false) {
    this.reading++
    const { chat: prior, draft, pending, temporary, notice, file, paused } = this.state
    if (prior.id) this.inactive.set(key(prior), { draft, pending, temporary, notice, file, paused })
    else if (paused?.length) this.newDrafts.set(prior.project ?? '', { draft, paused })
    const restored = this.inactive.get(key(chat))
    this.inactive.delete(key(chat))
    this.update({
      chat,
      notice: restored?.notice ?? '',
      draft: restored?.draft ?? '',
      pending: restored?.pending,
      paused: restored?.paused,
      file: restored?.file,
      temporary: restored?.temporary ?? [],
      revision: this.state.revision + 1,
      focus: focus ? this.state.focus + 1 : this.state.focus,
    })
  }
  fresh = (project?: string) => {
    if (this.jobs.length) return
    this.show(project ? { ...empty(), project } : empty(), true)
    const draft = this.newDrafts.get(project ?? '')
    if (draft) {
      this.newDrafts.delete(project ?? '')
      this.update(draft)
    }
  }
  async openSavedTemporary(target: Target, draft: string) {
    const { chat: prior, draft: original } = this.state
    if (!(await this.open(target))) return false
    // A brand new ordinary chat has no ID under which to park its unfinished message.
    if (!prior.id && original && !this.newDrafts.has(prior.project ?? ''))
      this.newDrafts.set(prior.project ?? '', { draft: original })
    if (draft) this.prefill(draft)
    return true
  }
  async open(target: Target) {
    if (this.jobs.length && target.id !== this.state.chat.id) return
    const version = ++this.reading
    try {
      // A background reply can finish between the server read and navigation.
      // In that case read the saved path again before mounting the feed.
      while (version === this.reading) {
        const before = this.writes
        const resume = this.agent && fileTurn(target)
        const { activeFile, ...data } = await this.api.call(
          '/read',
          resume ? { ...target, fileTurn: resume } : target,
        )
        if (version !== this.reading) return
        if (before !== this.writes) continue
        this.show(data)
        if (resume && !activeFile) fileTurn(target, null)
        if (resume && activeFile && !this.state.file)
          this.update({ file: { ...activeFile, source: null, managed: true } })
        return data
      }
    } catch (error) {
      if (version === this.reading) this.notice(describe(error))
    }
  }
  refresh = async () => {
    const version = ++this.listing
    try {
      const { chats, projects = [], projectError } = await this.api.call('/sessions')
      if (version !== this.listing) return
      const keys = new Set<string>()
      for (const chat of chats) {
        keys.add(chat.id + '/root')
        for (const branch of chat.branches) keys.add(chat.id + '/' + branch.id)
      }
      for (const id of this.mapViews.keys()) if (!keys.has(id + '/root')) this.mapViews.delete(id)
      for (const draft of this.inactive.keys()) if (!keys.has(draft)) this.inactive.delete(draft)
      for (const [id, entry] of this.traces) if (!keys.has(entry.source)) this.traces.delete(id)
      const active = this.state.chat
      if (!this.jobs.length && active.id && !keys.has(key(active))) {
        this.fresh()
        this.inactive.delete(key(active))
        this.notice('Эта беседа или ветка удалена.')
      }
      const current = this.state.chat
      const project = current.id
        ? chats.find((c) => c.id === current.id)?.project
        : projects.find((p) => p.id === current.project)?.id
      this.update({
        chats,
        projects,
        chat: current.project === project ? current : { ...current, project },
      })
      if (projectError) this.notice('Не удалось прочитать проекты. Все беседы доступны в общей истории.')
    } catch (error) {
      if (version === this.listing) this.notice(describe(error))
    }
  }
  async changeProject(change: ProjectChange) {
    const { project } = await this.api.call('/projects', change)
    await this.refresh()
    return project
  }
  async rename(target: Target, title: string) {
    const data = await this.api.call('/rename', { ...target, title })
    if (this.state.chat.id === target.id)
      this.update({ chat: { ...this.state.chat, branches: data.branches, title: data.title } })
    await this.refresh()
  }
  async remove(target: Target, cut?: BranchCut) {
    if (this.jobs.length) throw Error('Дождитесь завершения ответа.')
    if (cut && (!target.branch || target.branch === 'root')) throw Error('Выберите ветку.')
    const result = await this.api.call('/delete', { ...target, confirm: true, cut })
    this.writes++
    fileTurn(target, null)
    const prior = this.state.chats.find((row) => row.id === target.id)
    for (const { id } of prior?.branches ?? []) {
      if ('deleted' in result || !result.branches.some((branch) => branch.id === id))
        fileTurn({ id: target.id, branch: id }, null)
    }
    const { chat } = this.state
    if (chat.id === target.id) {
      if ('deleted' in result) this.fresh()
      else if (chat.branch !== 'root' && !result.branches.some((b) => b.id === chat.branch)) this.show(result)
      else this.update({ chat: { ...chat, branches: result.branches } })
    }
    for (const code of this.inactive.keys()) {
      const [id, branch] = code.split('/')
      if (
        id === target.id &&
        ('deleted' in result || (branch !== 'root' && !result.branches.some((b) => b.id === branch)))
      )
        this.inactive.delete(code)
    }
    await this.refresh()
  }
  private syncNotes(target: Target, notes: Note[]) {
    this.writes++
    const { chat } = this.state
    const active = key(chat) === key(target)
    if (active) this.update({ chat: { ...chat, notes } })
    // The garden and sidebar share the saved summary across all branches.
    // An inherited note is counted only where its original turn lives.
    if (!active || notes.some((n) => n.insight) || chat.notes.some((n) => n.insight)) void this.refresh()
  }
  async setUnderline(note: string, underline: boolean) {
    const target = this.target()
    const result = await this.api.call('/note', { ...target, note, underline })
    this.syncNotes(target, result.notes)
  }
  async setInsight(note: string, insight: boolean) {
    const target = this.target()
    const result = await this.api.call('/note', { ...target, note, insight })
    this.syncNotes(target, result.notes)
  }
  async deleteNote(note: string) {
    if (!note) throw Error('Не найдена запись для удаления.')
    const target = this.target()
    const result = await this.api.call('/delete', { ...target, note, confirm: true })
    if (!('deleted' in result)) this.syncNotes(target, result.notes)
  }

  async deleteTurn(target: Target, turn: string, notes: string[], last: boolean) {
    if (this.jobs.length) throw Error('Дождитесь завершения ответа.')
    if (this.deletingTurn || key(target) !== key(this.state.chat) || !turn)
      throw Error('Откройте нужную беседу и повторите попытку.')
    this.deletingTurn = true
    this.analysis?.abort()
    try {
      const { id, branch } = target
      const result = await this.api.call('/delete-turn', { id, branch, turn, notes, last, confirm: true })
      this.writes++
      this.traces.delete(id + '/' + turn)
      if (fileTurn(target) === turn) {
        fileTurn(target, null)
        this.patch(target, { file: undefined })
      }
      const { chat, draft } = this.state
      if ('deleted' in result) {
        if (chat.id === id) {
          this.show({ ...empty(), project: chat.project }, true)
          this.update({ draft })
        }
        this.inactive.delete(key(target))
      } else if (key(chat) === key(target)) {
        // Keep open disclosures attached to their original rows even when
        // the server returns a fresh copy with new ordinal positions.
        const keys = new Map(chat.turns.map((row: Pending) => [row.id, row.rowKey]))
        const turns = result.turns.map((row) => ({ ...row, rowKey: keys.get(row.id) }))
        this.update({ chat: { ...result, turns }, notice: '' })
      } else if (chat.id === id && chat.turns.some((item) => item.id === turn)) {
        await this.open(this.target())
      }
      await this.refresh()
    } catch (error) {
      if (
        (error instanceof RequestError && error.status === 409) ||
        (error instanceof Error && ['stale', 'branch', 'anchored'].includes(error.message))
      )
        throw Error('Беседа или заметки изменились. Откройте беседу заново и проверьте, что нужно удалить.')
      throw error
    } finally {
      this.deletingTurn = false
    }
  }

  // Bind an editor to the exact turn it was opened on. Its answer may finish
  // before the user clicks Save, while waiting for a fork, or after a stop.
  capture({ at, side, start, quote }: Anchor, forkTarget?: Target) {
    const anchor = { at, side, start, quote }
    const job = this.activeJob()
    const target = job?.target ?? this.target()
    const pending = job?.done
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
        const data = await this.api.call('/branch', { ...(forkTarget ?? target), ...source, question })
        if (signal.aborted) {
          await this.refresh()
          return
        }
        this.show(data)
        this.prefill(question)
        void this.refresh()
        void this.send(options)
      },
      note: async (
        text: string,
        edit?: Pick<Note, 'id'>,
        parent?: string,
        marker?: Marker,
        insight?: boolean,
      ) => {
        if (at === 'pending' && pending && job === this.activeJob() && this.state.pending?.stream) {
          const { temporary } = this.state
          const prior =
            marker &&
            temporary.find(
              (item) =>
                item.waiting &&
                item.marker &&
                item.side === side &&
                item.start === start &&
                item.quote === quote,
            )
          const next = {
            ...anchor,
            text,
            marker: insight && prior?.marker ? prior.marker : marker,
            insight: insight ?? prior?.insight,
            waiting: true,
          }
          this.update({
            temporary: prior ? temporary.map((item) => (item === prior ? next : item)) : [...temporary, next],
          })
          return
        }
        const source = at === 'pending' ? await resolve() : anchor
        await this.saveNote(target, source, text, { note: edit?.id, parent, marker, insight })
      },
    }
  }
  discard = (item: Temporary) => this.update({ temporary: this.state.temporary.filter((n) => n !== item) })
  private async saveNote(
    target: Target,
    anchor: Anchor,
    text: string,
    options: { note?: string; parent?: string; marker?: Marker; insight?: boolean },
  ) {
    const result = await this.api.call('/note', { ...target, ...anchor, ...options, text })
    this.syncNotes(target, result.notes)
  }
  private async settle(target: Target, saved?: Saved) {
    for (const item of this.local(target)?.temporary ?? []) {
      if (!item.waiting || !this.local(target)?.temporary.includes(item)) continue
      if (saved) {
        try {
          const { quote, side, start, text } = item
          await this.saveNote(target, { at: saved.turn, quote, side, start }, text, {
            marker: item.marker,
            insight: item.insight,
          })
          this.patch(target, { temporary: this.local(target)?.temporary.filter((n) => n !== item) ?? [] })
          continue
        } catch {
          this.patch(target, {
            notice: 'Не удалось сохранить заметку. Откройте «Заметки» и скопируйте текст.',
          })
        }
      }
      this.patch(target, {
        temporary:
          this.local(target)?.temporary.map((n) => (n === item ? { ...n, waiting: false } : n)) ?? [],
      })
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
  setAutoIdeas = (autoIdeas: boolean) => {
    if (!autoIdeas) this.analysis?.abort()
    this.update({ autoIdeas })
  }
  // Background work is optional and never holds up a question. A title gets
  // first use of an idle model. Reopening a saved chat never starts a job.
  private async afterReply(saved: Saved, job: Job) {
    const enabled = this.state.autoIdeas
    if (job.first) await this.suggest(job.target, saved.turn)
    if (!enabled || !this.state.autoIdeas || this.jobs.length || this.analysis) return
    const task = (this.analysis = new AbortController())
    this.update({ analyzing: true })
    try {
      await this.api.ideas({ ...saved, ...job.options, auto: true }, task.signal)
      this.update({ ideaRevision: this.state.ideaRevision + 1 })
    } catch {
      // Non-resident models, a new prompt or an invalid quote leave this
      // answer available for manual extraction from the map.
    } finally {
      if (this.analysis === task) {
        this.analysis = undefined
        this.update({ analyzing: false })
      }
    }
  }
  private activeJob() {
    return this.jobs.find((j) => key(j.target) === key(this.state.chat))
  }
  waiting(): ReadonlyArray<Pick<Job, 'id' | 'question'>> {
    return this.state.paused ?? this.jobs.slice(1).filter((j) => key(j.target) === key(this.state.chat))
  }
  removeWaiting = (id: number) => {
    const job = this.waiting().find((j) => j.id === id)
    if (!job) return
    const { paused } = this.state
    if (paused) {
      paused.find((j) => j.id === id)?.resolve()
      this.update({ paused: paused.length === 1 ? undefined : paused.filter((j) => j.id !== id) })
    } else if (this.activeJob()?.id === id) this.stop()
    else {
      const index = this.jobs.findIndex((j) => j.id === id)
      if (index <= 0) return
      this.jobs.splice(index, 1)[0].resolve()
      this.update({})
    }
  }
  resume = () => {
    const { paused, busy, chat } = this.state
    if (busy || !paused?.length || this.deletingTurn) return
    const idle = !this.jobs.length
    const target = this.target()
    for (const job of paused) job.target = target
    paused[0].first = !chat.turns.some((t) => t.branch === target.branch)
    this.analysis?.abort()
    this.jobs.push(...paused)
    this.update({ paused: undefined, pending: this.placeholder(paused[0]), notice: '' })
    if (idle) void this.run(paused[0], true)
  }
  private placeholder(job: Job): Pending {
    return {
      id: 'unsaved',
      branch: job.target.branch,
      question: job.question,
      model: job.options.model,
      answer: 'В очереди…',
    }
  }
  stop = () => {
    const job = this.activeJob()
    if (!job) return
    if (job === this.jobs[0]) return job.controller.abort()
    this.jobs.splice(this.jobs.indexOf(job), 1)
    const next = this.activeJob()
    if (next) next.first = job.first
    const { draft, pending } = this.state
    // Leave the cancelled text available to copy if the input is already in use.
    this.update({
      pending: next
        ? this.placeholder(next)
        : draft && pending
          ? { ...pending, answer: 'Снято с очереди. Вопрос не отправлен.' }
          : undefined,
      draft: draft || job.question,
      notice: 'Вопрос снят с очереди.',
    })
    job.resolve()
  }
  send(options: SendOptions, mode: 'send' | 'queue' = 'send') {
    if (this.deletingTurn) return
    const question = this.state.draft.trim()
    const active = this.activeJob()
    if (!question || (active && mode !== 'queue')) return
    if (!options.model) {
      this.notice('Сначала выберите локальную модель.')
      return
    }
    this.reading++
    // The first answer assigns the chat ID. All its followers share this
    // target so a burst of questions in a new chat creates just one tree.
    const target = active?.target ?? this.target()
    let resolve!: (saved?: Saved) => void
    const done = new Promise<Saved | undefined>((finish) => {
      resolve = finish
    })
    const first = !active && !this.state.chat.turns.some((t) => t.branch === target.branch)
    const file = this.state.file
    const job: Job = {
      id: ++this.jobSequence,
      target,
      file: file ? { name: file.name, version: file.version, managed: file.managed } : undefined,
      options: {
        ...options,
        power: this.state.power,
        ...(this.agent && (!file || file.managed) ? { agent: this.agent() } : {}),
      },
      project: !target.id ? this.state.chat.project : undefined,
      replyLength: this.state.replyLength,
      question,
      first,
      controller: new AbortController(),
      done,
      resolve,
    }
    if (mode === 'queue' && this.state.paused) {
      this.update({ draft: '', paused: [...this.state.paused, job] })
      return done
    }
    this.analysis?.abort()
    this.jobs.push(job)
    if (active || this.jobs.length === 1) {
      this.update({ draft: '' })
      if (!active) void this.run(job)
    } else
      this.update({
        draft: '',
        notice: 'Вопрос в очереди. Модель ответит после предыдущего запроса.',
        pending: this.placeholder(job),
      })
    return done
  }
  private async run(job: Job, queued = false) {
    const {
      target,
      question,
      options,
      controller: { signal },
    } = job
    const stream = new Answer()
    // Preserve an open disclosure from streaming to completion, but never
    // transfer it to a different reply when an earlier row is removed.
    const rowKey = 'live:' + ++this.rowSequence
    let saved: Saved | undefined
    const local = this.local(target)
    // Follow edits published by earlier tasks in this branch. Never pass an
    // old file version or a launch command into the next request.
    if (queued && job.options.agent) {
      const file = local?.file
      job.file = file?.managed ? { name: file.name, version: file.version, managed: true } : undefined
    }
    this.patch(target, {
      notice: 'Проверяю модель…',
      pending: queued ? { ...this.placeholder(job), answer: 'Отправляю…' } : undefined,
    })
    try {
      const response = await this.api.send(
        {
          ...target,
          ...options,
          question,
          replyLength: job.replyLength,
          project: target.id ? undefined : job.project,
          ...(job.file
            ? {
                [job.file.managed ? 'activeFile' : 'file']: {
                  name: job.file.name,
                  version: job.file.version,
                },
              }
            : {}),
        },
        signal,
      )
      const pending = {
        rowKey,
        id: 'pending',
        question,
        branch: target.branch,
        answer: '',
        model: options.model,
        stream,
      }
      this.patch(target, {
        pending,
        notice: '',
      })
      const result = await readAnswer(response, stream.append, stream.meter, stream)
      if (!result.saved.turn) throw Error('Ответ прерван.')
      saved = { id: result.saved.id, turn: result.saved.turn }
      this.remember(saved, target.branch, stream.trace())
      const { chat } = this.state
      const turn: Pending = {
        rowKey,
        question,
        model: options.model,
        branch: target.branch,
        id: saved.turn,
        answer: result.answer,
        ...(result.saved.energy ? { energy: result.saved.energy } : {}),
      }
      if (result.saved.activeFile) {
        fileTurn({ id: saved.id, branch: target.branch }, saved.turn)
        this.patch(target, { file: { ...result.saved.activeFile, source: null, managed: true } })
      } else if (job.file && result.saved.file) {
        const base = result.saved.file
        const blocks = [...markdownParts(result.answer.replace(/\r\n/g, '\n'), false)].filter(
          (p) => p.type === 'pre' && p.end !== undefined,
        )
        const proposal = blocks.length === 1 ? blocks[0].value : undefined
        this.patch(target, {
          file: { ...base, proposal: proposal?.trim() && proposal !== base.source ? proposal : undefined },
          notice:
            blocks.length > 1
              ? 'Выберите нужный блок кнопкой «В файл».'
              : base.version === null && !proposal?.trim()
                ? 'Файл ещё не создан. Попросите модель вернуть весь код одним блоком.'
                : '',
        })
      }
      this.writes++
      this.listing++
      if (key(chat) === key(target)) {
        target.id = saved.id
        const turns = chat.turns.some((t) => t.id === turn.id) ? chat.turns : [...chat.turns, turn]
        this.update({ chat: { ...chat, id: saved.id, turns }, pending: undefined })
      } else this.patch(target, { pending: undefined })
      void this.refresh()
    } catch (error) {
      const local = this.local(target)
      const pending = local?.pending
      this.patch(target, {
        notice: signal.aborted ? 'Генерация остановлена.' : describe(error),
        draft: local?.draft || question,
        pending: pending
          ? {
              ...pending,
              id: 'unsaved',
              stream: undefined,
              trace: stream.trace(),
              answer: (stream.snapshot() || 'Ответ не получен.') + ' [не сохранено]',
            }
          : undefined,
      })
      if (key(this.state.chat) === key(target)) this.onFailure(error)
    } finally {
      stream.finish()
      await this.settle(target, saved)
      this.jobs.shift()
      if (!saved) {
        const remaining = this.jobs.filter((j) => key(j.target) === key(target))
        if (remaining.length) {
          this.jobs = this.jobs.filter((j) => key(j.target) !== key(target))
          this.patch(target, { paused: remaining })
        }
      }
      const waitingHere = this.jobs.find((j) => key(j.target) === key(target))
      if (waitingHere && waitingHere !== this.jobs[0])
        this.patch(target, { pending: this.placeholder(waitingHere), notice: 'Вопрос в очереди.' })
      this.update({})
      job.resolve(saved)
      const next = this.jobs[0]
      if (next) void this.run(next, true)
      else if (saved) void this.afterReply(saved, job)
    }
  }
}
