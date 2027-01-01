import { nativeHost, newRequestId } from '../api/native'
import { tr } from '../i18n'
import { prepareAttachment, withAttachment, type DraftAttachment, type Attachment } from './attachment'
import type { TaskRequest } from '../api/tasks'
import { actionIntent } from '../../../client/action-intent.mjs'
import { turnProtocol, type Selection } from '../../../client/turn-protocol.mjs'
import { markdownParts } from '../markdown/parser'
import { ceiling, type GenerationBudget, type PowerMode } from './energy'
import { replyLengths, type ReplyLength } from '../../../client/prompt.mjs'
import { minThinkingTokens } from '../../../client/strategy-settings.mjs'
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
import { describe, readAnswer, RequestError, InterruptedTurnError } from '../api/transport'
import type { MapView } from './graph'
import { Answer, type Trace } from './answer'
import type { questionRecovery } from './questionRecovery'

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
export type Mode = Selection['mode']
export type Pending = Turn & {
  mode?: Mode
  stream?: Answer
  trace?: Trace
  rowKey?: string
  preparing?: boolean
}
export type ThreadState = {
  chats: Summary[]
  archive: Summary[]
  projects: Project[]
  chat: Conversation
  draft: string
  power: PowerMode
  chatThinking: boolean
  autoContinue: boolean
  budget: GenerationBudget
  replyLength: ReplyLength
  notice: string
  file?: WorkingFile
  attachment?: DraftAttachment
  mode: Mode
  uncertain?: boolean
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
type SendOptions = { assistant?: true; power?: PowerMode; model: string; allowMultiple: boolean }

type Local = Pick<
  ThreadState,
  'mode' | 'draft' | 'attachment' | 'pending' | 'file' | 'temporary' | 'notice' | 'paused' | 'uncertain'
>
type FileRef = { name: string; version: string }
type RequestKind =
  | { protocol: 1; requestId: string; thinking: boolean; selection: Selection }
  | {
      protocol?: never
      attachment?: Attachment
      replyThinking?: boolean
      file?: Pick<WorkingFile, 'name' | 'version'>
      selection?: never
      requestId?: never
    }
type Job = {
  budget?: GenerationBudget
  autoContinue?: boolean
  path?: string[]
  id: number
  target: Target
  question: string
  editDraft?: string
  first: boolean
  project?: string
  request: RequestKind
  attachment?: DraftAttachment
  createsOrEdits?: { name?: string }
  dependsOn?: number
  options: SendOptions
  replyLength: ReplyLength
  controller: AbortController
  done: Promise<Saved | undefined>
  resolve: (saved?: Saved) => void
}

// Capture permissions separately from model/power options. The client can predict
// a file dependency for display. Only the server can authorize an operation.
function snapshotRequest(
  local: Local & Pick<ThreadState, 'chatThinking'>,
  question: string,
  preferences: AgentSettings | undefined,
  predecessors: Job[],
  { supportsThinking, editVariants, supportsDraftProfiles }: OwnerApi,
): Pick<Job, 'request' | 'createsOrEdits' | 'dependsOn'> {
  const { file } = local
  // Only hosts advertising attachments accept them on the owner chat endpoint.
  if (local.attachment?.content)
    return { request: { attachment: local.attachment.content, replyThinking: local.chatThinking } }
  if (file && !file.managed) return { request: { file: { name: file.name, version: file.version } } }
  if (!preferences) return { request: supportsThinking ? { replyThinking: local.chatThinking } : {} }
  const { strategy, maxRepairs, checkSeconds } = preferences
  // The agent's optional plan and the chat model's reasoning are independent.
  const thinking = local.mode === 'chat' ? local.chatThinking : preferences.thinking
  const base = { protocol: turnProtocol, requestId: newRequestId(), thinking } as const
  if (local.mode === 'chat') return { request: { ...base, selection: { mode: 'chat' as const } } }

  const selection: Selection = {
    mode: 'agent',
    strategy: strategy === 'once' ? 'once' : 'repair',
    maxRepairs,
    checkSeconds,
    ...(strategy === 'repair' && preferences.editProfile && editVariants?.includes(preferences.editProfile)
      ? { editProfile: preferences.editProfile }
      : {}),
    ...(supportsDraftProfiles && preferences.draftProfile ? { draftProfile: preferences.draftProfile } : {}),
  }
  const request = { ...base, selection }
  const action = actionIntent(question)
  if (action?.operation === 'create') return { request, createsOrEdits: { name: action.name } }
  if (!action || (action.operation !== 'edit' && action.operation !== 'run')) return { request }
  const previous = predecessors
    .slice()
    .reverse()
    .find((j) => j.createsOrEdits && (!action.name || action.name === j.createsOrEdits.name))
  // An unrelated traceback cannot silently detach the selected script and
  // redirect an edit to another one. The host rejects a mismatched target.
  if (
    !previous &&
    file?.managed &&
    file.version &&
    ('traceback' in action || !action.name || file.name === action.name)
  )
    selection.target = { name: file.name, version: file.version }
  return {
    request,
    dependsOn: previous?.id,
    createsOrEdits:
      action.operation === 'edit'
        ? { name: action.name || previous?.createsOrEdits?.name || selection.target?.name }
        : undefined,
  }
}

function missingFile(job: Job, file?: WorkingFile) {
  if (!job.request.protocol) {
    const target = job.request.file
    return !!target && (!file || file.managed || file.name !== target.name || file.version !== target.version)
  }
  const selection = job.request.selection
  if (selection.mode !== 'agent') return false
  const target = selection.target
  if (!target) return job.dependsOn !== undefined
  return !file?.managed || file.name !== target.name || file.version !== target.version
}

export function thinkingLimit(replyLength: ReplyLength, power: PowerMode, budget?: GenerationBudget) {
  const cap = budget?.threadsOnly ? undefined : ceiling(power, false)
  if (cap != null && cap < minThinkingTokens)
    return tr('Лимит профиля питания —') + ' ' + cap + ' ' + tr('ток.')
  const tokens = typeof replyLength === 'string' ? replyLengths[replyLength].tokens : replyLength.tokens
  return tokens != null && tokens < minThinkingTokens
    ? tr('Для размышлений нужно от') + ' ' + minThinkingTokens + ' ' + tr('ток.')
    : ''
}

// A per-tab store. API calls own data, React owns presentation, and a stream
// publishes token updates separately from the history and composer snapshots.
export class Threads {
  private state: ThreadState = {
    chats: [],
    archive: [],
    projects: [],
    chat: empty(),
    draft: '',
    mode: 'chat',
    power: 'standard',
    chatThinking: false,
    autoContinue: true,
    budget: {},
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
  private newDrafts = new Map<string, Pick<Local, 'draft' | 'paused' | 'mode' | 'uncertain'>>()
  private jobs: Job[] = []
  private jobSequence = 0
  private deletingTurn = false
  private analysis?: AbortController
  private writes = 0
  private reading = 0
  private listing = 0

  constructor(
    readonly api: OwnerApi,
    private onFailure: (error: unknown) => void = () => {},
    private readonly agent?: (mode: Mode) => AgentSettings | undefined,
    private readonly recovery?: typeof questionRecovery,
  ) {
    Object.assign(this.state, this.recover(this.state.chat))
  }
  private recover(chat: Conversation) {
    const draft = this.recovery?.read(chat)
    const requestId = nativeHost && this.recovery?.requestId(chat)
    if (draft && requestId) {
      void this.confirmed(chat, requestId, draft).then((result) => {
        if (
          !result ||
          this.state.chat !== chat ||
          this.state.busy ||
          this.state.draft !== draft ||
          this.recovery?.requestId(chat) !== requestId
        )
          return
        this.recovery.forget(chat)
        this.update({
          chat: result.chat,
          pending: undefined,
          draft: '',
          notice: tr('Ответ найден в истории.'),
        })
        void this.refresh()
      })
    }
    if (draft)
      return {
        draft,
        notice: tr('Восстановлен текст запроса. Перед повторной отправкой проверьте историю и вложения.'),
      }
  }
  // Only reconcile a trusted receipt with the original branch and question.
  // A read failure leaves the draft intact and never sends another command.
  private async confirmed(target: Target, requestId: string, question: string) {
    try {
      const state = await this.api.call('/receipt', { requestId })
      if (state.state !== 'saved') return
      const { id, branch, turn } = state.result
      if (!id || !turn || branch !== target.branch || (target.id && target.id !== id)) return
      const chat = await this.api.call('/read', { id, branch })
      const row = chat.turns.find((t) => t.id === turn)
      if (chat.id === id && chat.branch === branch && row?.branch === branch && row.question === question)
        return { chat, saved: { id, turn }, row }
    } catch {
      // The confirmation channel may be offline too.
    }
  }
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
  // A larger budget never opts the user back in after a constrained request.
  private changeBudget(replyLength: ReplyLength, power: PowerMode, budget = this.state.budget) {
    this.update({
      replyLength,
      power,
      budget,
      chatThinking: this.state.chatThinking && !thinkingLimit(replyLength, power, budget),
    })
  }
  setPower = (power: PowerMode) => {
    // Choosing another power profile restores its advertised limits.
    const budget = { ...this.state.budget }
    delete budget.threadsOnly
    this.changeBudget(this.state.replyLength, power, budget)
  }
  setReplyLength = (length: ReplyLength) => this.changeBudget(length, this.state.power)
  setChatThinking = (enabled: boolean) => {
    this.update({
      chatThinking: enabled && !thinkingLimit(this.state.replyLength, this.state.power, this.state.budget),
    })
  }
  setAutoContinue = (autoContinue: boolean) => this.update({ autoContinue })
  setBudget = (budget: GenerationBudget) =>
    this.changeBudget(this.state.replyLength, this.state.power, budget)
  setMode = (mode: Mode) => {
    const { file } = this.state
    if (this.state.attachment && mode !== 'chat') return this.notice(tr('Сначала уберите вложение.'))
    if (!this.agent || (file && !file.managed)) return
    this.update({ mode, focus: this.state.focus + 1 })
  }
  acknowledgeResult = () => this.update({ uncertain: false, notice: '' })
  setAttachment = (attachment?: DraftAttachment) => this.update({ attachment, notice: '' })
  async pickAttachment(file: File, pdf: boolean) {
    if (this.state.busy || this.state.mode !== 'chat' || (this.state.file && !this.state.file.managed)) return
    const name = file.name.replace(/[^\p{L}\p{N}_. ()-]/gu, '_').slice(-100) || tr('Файл')
    const loading = { name }
    this.setAttachment(loading)
    try {
      const prepared = await prepareAttachment(file, pdf)
      if (this.state.attachment === loading) this.setAttachment({ name, ...prepared })
    } catch (error) {
      if (this.state.attachment === loading) this.update({ attachment: undefined, notice: describe(error) })
    }
  }
  attach = (file?: WorkingFile) => {
    if (file && this.state.attachment) return this.notice(tr('Сначала уберите вложение.'))
    fileTurn(this.target(), null)
    this.update({
      file,
      mode: file && !file.managed ? 'chat' : this.state.mode,
      notice: '',
      focus: this.state.focus + 1,
    })
  }
  type = (draft: string) => {
    const { busy, chat, draft: previous, notice, pending } = this.state
    if (!busy && previous && (notice || pending) && this.recovery?.read(chat) === previous) {
      this.recovery.forget(chat)
      if (!pending) return this.update({ draft, notice: '' })
    }
    this.update({ draft })
  }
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
    const { chat: prior, draft, pending, temporary, notice, file, paused, mode, uncertain } = this.state
    if (prior.id)
      this.inactive.set(key(prior), { draft, pending, temporary, notice, file, paused, mode, uncertain })
    else if (paused?.length || uncertain || (draft && chat.id))
      this.newDrafts.set(prior.project ?? '', { draft, paused, mode, uncertain })
    const restored = this.inactive.get(key(chat))
    this.inactive.delete(key(chat))
    this.update({
      chat,
      attachment: undefined,
      mode: restored?.mode ?? 'chat',
      uncertain: restored?.uncertain,
      notice: restored?.notice ?? '',
      draft: restored?.draft ?? '',
      pending: restored?.pending,
      paused: restored?.paused,
      file: restored?.file,
      temporary: restored?.temporary ?? [],
      ...(!restored && this.recover(chat)),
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
  // Reading is separate from conversations. Never submit card content,
  // carry agent permissions over, or overwrite a waiting first question.
  startCardDraft(text: string) {
    const { chat, draft, attachment, file, paused, uncertain, pending } = this.state
    if (
      this.jobs.length ||
      attachment ||
      file ||
      paused?.length ||
      uncertain ||
      pending ||
      (!chat.id && draft) ||
      this.newDrafts.has('') ||
      this.recovery?.read(empty())
    )
      return false
    this.fresh()
    this.update({ mode: 'chat', draft: text })
    return true
  }
  async openSavedTemporary(target: Target, draft: string) {
    if (!(await this.open(target))) return false
    if (draft) this.prefill(draft)
    return true
  }
  prepareVisit(target: Target, managedTurn?: string) {
    const { chat, draft, mode } = this.state
    if (!chat.id && draft) this.newDrafts.set(chat.project ?? '', { draft, mode })
    if (!this.agent || !target.id || !managedTurn || this.local(target)?.file) return
    // The host verifies the reference before restoring a managed file.
    fileTurn(target, managedTurn)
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
  private discardBranch(code: string) {
    const [id, branch] = code.split('/')
    fileTurn({ id, branch }, null)
    for (const job of this.inactive.get(code)?.paused ?? []) job.resolve()
    this.inactive.delete(code)
  }
  refresh = async () => {
    const version = ++this.listing
    try {
      const { chats: all, projects = [], projectError } = await this.api.call('/sessions')
      if (version !== this.listing) return
      const archive = all.filter((row) => row.archived)
      const chats = archive.length ? all.filter((row) => !row.archived) : all
      const keys = new Set<string>()
      // Archived branches retain their parked drafts and map positions.
      for (const chat of all) {
        keys.add(chat.id + '/root')
        for (const branch of chat.branches) keys.add(chat.id + '/' + branch.id)
      }
      for (const id of this.mapViews.keys()) if (!keys.has(id + '/root')) this.mapViews.delete(id)
      this.recovery?.prune(keys)
      for (const draft of this.inactive.keys()) if (!keys.has(draft)) this.discardBranch(draft)
      for (const [id, entry] of this.traces) if (!keys.has(entry.source)) this.traces.delete(id)
      const active = this.state.chat
      if (!this.jobs.length && active.id && archive.some((row) => row.id === active.id)) {
        this.fresh()
        this.notice(tr('Беседа в архиве. Восстановить её можно в саду.'))
      } else if (!this.jobs.length && active.id && !keys.has(key(active))) {
        this.fresh()
        this.discardBranch(key(active))
        this.notice(tr('Эта беседа или ветка удалена.'))
      }
      const current = this.state.chat
      const project = current.id
        ? chats.find((c) => c.id === current.id)?.project
        : projects.find((p) => p.id === current.project)?.id
      this.update({
        chats,
        archive,
        projects,
        chat: current.project === project ? current : { ...current, project },
      })
      if (projectError) this.notice(tr('Не удалось прочитать проекты. Все беседы доступны в общей истории.'))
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
  async setArchived(row: Summary, archived: boolean) {
    if (this.jobs.length) throw Error(tr('Дождитесь завершения ответа.'))
    if (row.revision === undefined) throw Error(tr('Обновите список бесед.'))
    try {
      await this.api.call('/archive', { id: row.id, revision: row.revision, archived })
      this.writes++
    } finally {
      await this.refresh()
    }
  }
  async remove(target: Target, cut?: BranchCut, reviewed?: Summary) {
    if (this.jobs.length) throw Error(tr('Дождитесь завершения ответа.'))
    if (cut && (!target.branch || target.branch === 'root')) throw Error(tr('Выберите ветку.'))
    const expected =
      reviewed?.revision === undefined
        ? undefined
        : { revision: reviewed.revision, archived: !!reviewed.archived }
    const result = await this.api.call('/delete', { ...target, confirm: true, cut, expected })
    this.writes++
    fileTurn(target, null)
    const prior = reviewed ?? this.state.chats.find((row) => row.id === target.id)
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
        this.discardBranch(code)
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
    if (!note) throw Error(tr('Не найдена запись для удаления.'))
    const target = this.target()
    const result = await this.api.call('/delete', { ...target, note, confirm: true })
    if (!('deleted' in result)) this.syncNotes(target, result.notes)
  }

  async deleteTurn(target: Target, turn: string, notes: string[], last: boolean, active: Target = target) {
    if (this.jobs.length) throw Error(tr('Дождитесь завершения ответа.'))
    if (this.deletingTurn || target.id !== active.id || key(active) !== key(this.state.chat) || !turn)
      throw Error(tr('Откройте нужную беседу и повторите попытку.'))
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
        this.discardBranch(key(target))
      } else if (key(chat) === key(target)) {
        // Keep open disclosures attached to their original rows even when
        // the server returns a fresh copy with new ordinal positions.
        const keys = new Map(chat.turns.map((row: Pending) => [row.id, row.rowKey]))
        const turns = result.turns.map((row) => ({ ...row, rowKey: keys.get(row.id) }))
        this.update({ chat: { ...result, turns }, notice: '' })
      } else if (chat.id === id) {
        // The map can target another branch. Keep the current composer and
        // remove any inherited copy without navigating to the edited branch.
        this.update({
          chat: {
            ...chat,
            branches: result.branches,
            title: result.title,
            turns: chat.turns.filter((item) => item.id !== turn),
            notes: chat.notes.filter((note) => note.at !== turn),
          },
          ideaRevision: this.state.ideaRevision + 1,
        })
      }
      await this.refresh()
    } catch (error) {
      if (
        (error instanceof RequestError && error.status === 409) ||
        (error instanceof Error && ['stale', 'branch', 'anchored'].includes(error.message))
      )
        throw Error(
          tr('Беседа или заметки изменились. Откройте беседу заново и проверьте, что нужно удалить.'),
        )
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
          if (!saved) throw Error(tr('Ответ не сохранён. Скопируйте текст перед закрытием.'))
          return { ...anchor, at: saved.turn }
        }
      }
      return anchor
    }
    const atHead = () => {
      const { chat, busy, pending, file, mode, paused } = this.state
      return (
        !forkTarget &&
        !busy &&
        !pending &&
        !paused?.length &&
        mode === 'chat' &&
        !file &&
        !this.state.attachment &&
        key(target) === key(chat) &&
        side === 'answer' &&
        chat.turns.at(-1)?.id === at &&
        chat.turns.at(-1)?.branch === chat.branch
      )
    }
    return {
      canCompare: atHead(),
      fork: async (question: string, options: SendOptions, signal: AbortSignal, variant = false) => {
        const source = await resolve()
        if (signal.aborted) return
        if (variant) {
          if (!atHead()) throw Error(tr('Ветка изменилась. Выберите последний ответ ещё раз.'))
          if (!options.model) throw Error(tr('Сначала выберите модель.'))
          if (this.state.draft.trim() && this.state.draft.trim() !== question)
            throw Error(tr('В исходной ветке есть другой черновик. Сохраните его перед сравнением.'))
        }
        const data = await this.api.call('/branch', {
          ...(forkTarget ?? target),
          ...source,
          question,
          ...(variant ? { variant: true } : {}),
        })
        if (signal.aborted) {
          await this.refresh()
          return
        }
        if (variant) {
          if (!data.branches.some((b) => b.id === data.branch && b.variant))
            throw Error(tr('Сервер не поддерживает сравнение. Обновите Kepos.'))
          if (!atHead() || (this.state.draft.trim() && this.state.draft.trim() !== question)) {
            await this.refresh()
            throw Error(tr('Создана пустая ветка. Черновик изменился, вопрос не отправлен.'))
          }
          // show() parks this draft in the parent only. Never submit the second request implicitly.
          this.update({
            draft: question,
            notice: tr('Для сравнения выберите другой режим или модель и отправьте вопрос.'),
          })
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
    const result = await this.api.call(
      '/note',
      nativeHost && options.note
        ? { ...target, note: options.note, marker: options.marker, insight: options.insight, text }
        : { ...target, ...anchor, ...options, text },
    )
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
            notice: tr('Не удалось сохранить заметку. Откройте «Заметки» и скопируйте текст.'),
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
      const { model, allowMultiple } = job.options
      await this.api.ideas({ id: saved.id, turn: saved.turn, model, allowMultiple, auto: true }, task.signal)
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
  private waitingJobs() {
    return this.state.paused ?? this.jobs.slice(1).filter((j) => key(j.target) === key(this.state.chat))
  }
  waiting(): ReadonlyArray<Pick<Job, 'id' | 'question' | 'request' | 'dependsOn' | 'editDraft'>> {
    return this.waitingJobs()
  }
  // Keep the editor with the job, including across a branch switch or a
  // pause while the preceding answer finishes. Never touch the composer.
  draftWaiting = (id: number, draft?: string) => {
    const job = this.waitingJobs().find((j) => j.id === id)
    if (!job) return
    job.editDraft = draft
    this.update({})
  }
  private refreshWaiting() {
    const first = this.activeJob()
    if (this.state.paused || (first && this.jobs[0] === first)) return this.update({})
    this.update({
      pending: first ? this.placeholder(first) : undefined,
      notice: first ? tr('Вопрос в очереди.') : '',
    })
  }
  saveWaiting = (id: number) => {
    const job = this.waitingJobs().find((j) => j.id === id)
    const question = job?.editDraft?.trim()
    if (!job || !question) return tr('Введите текст вопроса.')
    if (withAttachment(question, job.attachment).length > 8000)
      return tr('Сократите вопрос, чтобы поместилось название файла.')
    if (job.request.selection?.mode === 'agent') {
      const before = actionIntent(job.question),
        after = actionIntent(question)
      if (before?.operation !== after?.operation || before?.name !== after?.name)
        return tr('Для другого файла или действия добавьте новый вопрос.')
    }
    job.question = question
    delete job.editDraft
    this.refreshWaiting()
    return ''
  }
  moveWaiting = (id: number, by: -1 | 1) => {
    const waiting = this.waitingJobs()
    const index = waiting.findIndex((j) => j.id === id)
    const job = waiting[index],
      other = waiting[index + by]
    if (!job || !other || job.dependsOn === other.id || other.dependsOn === id) return
    // Keep requests from other branches in their original slots.
    const queue = this.state.paused ? [...this.state.paused] : this.jobs
    const i = queue.indexOf(job),
      j = queue.indexOf(other)
    queue[i] = other
    queue[j] = job
    if (this.state.paused) return this.update({ paused: queue })
    if (job.first || other.first) [job.first, other.first] = [other.first, job.first]
    this.refreshWaiting()
  }
  removeWaiting = (id: number) => {
    const job = this.waitingJobs().find((j) => j.id === id)
    if (!job) return
    const { paused } = this.state
    if (paused) {
      job.resolve()
      this.update({ paused: paused.length === 1 ? undefined : paused.filter((j) => j.id !== id) })
    } else {
      const index = this.jobs.indexOf(job)
      if (index <= 0) return
      this.jobs.splice(index, 1)[0].resolve()
      const next = this.activeJob()
      if (job.first && next) next.first = true
      this.refreshWaiting()
    }
  }
  clarifyFirst = () => {
    const job = this.state.paused?.[0]
    if (!job || this.state.busy) return
    if (this.state.draft) {
      this.notice(tr('Сохраните текущий черновик перед уточнением вопроса.'))
      return
    }
    this.removeWaiting(job.id)
    if (job.request.selection) this.setMode(job.request.selection.mode)
    this.prefill(job.question)
    this.notice(tr('Проверьте имя файла и отправьте вопрос заново.'))
  }
  firstNeedsFile = () => {
    const job = this.state.paused?.[0]
    return !!job && missingFile(job, this.state.file)
  }
  resume = () => {
    const { paused, busy, chat, uncertain } = this.state
    if (
      busy ||
      !paused?.length ||
      paused.some((j) => j.editDraft !== undefined) ||
      uncertain ||
      this.deletingTurn ||
      this.firstNeedsFile()
    )
      return
    const idle = !this.jobs.length
    const target = this.target()
    for (const job of paused) {
      job.target = target
      if (job.path) job.path = this.state.chat.turns.map((t) => t.id)
    }
    paused[0].first = !chat.turns.some((t) => t.branch === target.branch)
    this.analysis?.abort()
    this.jobs.push(...paused)
    this.update({ paused: undefined, pending: this.placeholder(paused[0]), notice: '' })
    if (idle) void this.run(paused[0], true)
  }
  private placeholder(job: Job): Pending {
    return {
      rowKey: 'live:' + job.id,
      id: 'unsaved',
      branch: job.target.branch,
      question: withAttachment(job.question, job.attachment),
      mode: job.request.selection?.mode,
      model: job.options.model,
      answer: tr('В очереди…'),
    }
  }
  stop = () => {
    const job = this.activeJob()
    if (!job) return
    if (job === this.jobs[0]) return job.controller.abort()
    this.jobs.splice(this.jobs.indexOf(job), 1)
    this.pause(job.target)
    const { draft, pending } = this.state
    // Leave the cancelled text available to copy if the input is already in use.
    this.update({
      pending:
        draft && pending ? { ...pending, answer: tr('Снято с очереди. Вопрос не отправлен.') } : undefined,
      draft: draft || job.question,
      ...(!draft && !this.state.attachment && job.attachment ? { attachment: job.attachment } : {}),
      notice: tr('Вопрос снят с очереди.'),
    })
    job.resolve()
  }
  // Explicit handoff to the local host. Never duplicate a job from the
  // tab queue, hand off a manual attachment or persist an unsent draft.
  taskRequest(model: string, allowMultiple: boolean, files = false): TaskRequest {
    const { chat, draft, mode, file, power, replyLength, uncertain } = this.state
    const question = draft.trim()
    if (this.state.attachment) throw Error(tr('Вложения можно отправить только в чате.'))
    if (!model || !question) throw Error(tr('Выберите модель и напишите задачу.'))
    if (nativeHost && (this.deletingTurn || allowMultiple || (files && mode !== 'agent')))
      throw Error(tr('Локальные задачи недоступны.'))
    if (nativeHost && mode === 'chat') {
      if (file && !file.managed) throw Error(tr('Локальные задачи недоступны.'))
      return {
        protocol: turnProtocol,
        requestId: newRequestId(),
        selection: { mode: 'chat' },
        thinking: this.state.chatThinking,
        autoContinue: this.state.autoContinue,
        budget: this.state.budget,
        ...this.target(),
        model,
        question,
        allowMultiple,
        power,
        replyLength,
        ...(!chat.id && chat.project ? { project: chat.project } : {}),
      }
    }
    if (!this.agent || (file && !file.managed) || this.deletingTurn || (mode === 'agent' && uncertain))
      throw Error(tr('Перед продолжением проверьте состояние файла в беседе.'))
    if (files && mode !== 'agent') throw Error(tr('Выберите режим «Агент».'))
    const { request } = snapshotRequest(this.state, question, this.agent(mode), [], this.api)
    if (!request.protocol) throw Error(tr('Локальные задачи недоступны.'))
    if (files && request.selection.mode === 'agent') delete request.selection.target
    return {
      ...request,
      ...(files && nativeHost ? { path: chat.turns.map((turn) => turn.id) } : {}),
      ...this.target(),
      model,
      question,
      allowMultiple,
      power,
      replyLength,
      ...(!chat.id && chat.project ? { project: chat.project } : {}),
    }
  }
  // The job occupies the foreground slot like a send, but never consumes the
  // draft or grows the path. Queued questions still follow the same tip.
  continueAnswer = async (turn: Turn) => {
    const { chat, power, replyLength, pending, uncertain } = this.state
    const send = this.api.continueAnswer
    if (
      !nativeHost ||
      !send ||
      !chat.id ||
      pending ||
      uncertain ||
      this.jobs.length ||
      this.deletingTurn ||
      turn !== chat.turns.at(-1) ||
      turn.branch !== chat.branch ||
      !canContinue(turn)
    )
      return
    const requestId = newRequestId()
    const target = this.target()
    const controller = new AbortController()
    let resolve!: (saved?: Saved) => void
    const done = new Promise<Saved | undefined>((finish) => {
      resolve = finish
    })
    const stream = new Answer()
    stream.append(turn.answer)
    stream.stage(tr('Продолжаю ответ…'))
    this.reading++
    this.analysis?.abort()
    this.jobs.push({
      id: ++this.jobSequence,
      target,
      request: {},
      first: false,
      question: turn.question,
      replyLength,
      options: { model: turn.model, allowMultiple: false, power },
      controller,
      done,
      resolve,
    })
    this.update({ pending: { ...turn, stream }, notice: '' })
    let saved: Saved | undefined
    let failure: unknown
    try {
      try {
        const response = await send(
          {
            ...target,
            requestId,
            path: chat.turns.map((t) => t.id),
            answer: turn.answer,
            budget: this.state.budget,
            power,
            replyLength,
          },
          controller.signal,
        )
        const result = await readAnswer(response, stream.append, stream.meter, stream)
        if (result.saved.id !== chat.id || result.saved.turn !== turn.id) throw new InterruptedTurnError()
      } catch (error) {
        failure = error
      }
      const found = await this.confirmed(target, requestId, turn.question)
      if (!found || found.saved.turn !== turn.id || !found.row.answer.startsWith(turn.answer)) {
        this.patch(target, {
          notice: controller.signal.aborted
            ? tr('Генерация остановлена.')
            : failure instanceof RequestError
              ? describe(failure)
              : tr('Продолжение не подтверждено. Обновите историю перед повтором.'),
        })
        return
      }
      saved = found.saved
      this.writes++
      this.remember(saved, target.branch, stream.trace())
      // A user may now be reading a child fork that inherited this answer.
      const current = this.state.chat
      if (current.id === saved.id && current.turns.some((t) => t.id === turn.id))
        this.update({
          chat: { ...current, turns: current.turns.map((t) => (t.id === turn.id ? found.row : t)) },
        })
      void this.refresh()
    } finally {
      stream.finish()
      this.patch(target, { pending: undefined })
      await this.settle(target, saved)
      this.jobs.shift()
      if (!saved) this.pause(target)
      resolve(saved)
      this.advance()
    }
  }
  send(options: SendOptions, delivery: 'send' | 'queue' = 'send') {
    if (this.deletingTurn) return
    const { attachment } = this.state
    if (attachment && !attachment.content) return this.notice(tr('Дождитесь подготовки файла.'))
    if (attachment && (!options.model.startsWith('ollama:') || this.state.mode !== 'chat'))
      return this.notice(tr('Выберите модель Ollama и режим «Чат».'))
    if (attachment?.content?.kind === 'pdf' && !attachment.content.first)
      return this.notice(tr('Укажите начальную страницу.'))
    const question = this.state.draft.trim() || (attachment ? tr('Прочитай вложение и извлеки текст.') : '')
    if (withAttachment(question, attachment).length > 8000)
      return this.notice(tr('Сократите вопрос, чтобы поместилось название файла.'))
    const active = this.activeJob()
    if (!question || (active && delivery !== 'queue')) return
    if (this.state.mode === 'agent' && this.state.uncertain) {
      this.notice(tr('Сверьте историю и файл перед новым действием.'))
      return
    }
    if (!options.model) {
      this.notice(tr('Сначала выберите локальную модель.'))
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
    const prior =
      delivery === 'queue' && this.state.paused
        ? this.state.paused
        : this.jobs.filter((j) => key(j.target) === key(target))
    // A queued job snapshots opt-in only for an ordinary, text-only turn.
    // Re-check the current attachment state in case the composer just changed.
    if (options.assistant && (!nativeHost || attachment || this.state.file || this.state.mode !== 'chat')) {
      options = { ...options }
      delete options.assistant
    }
    const job: Job = {
      autoContinue: nativeHost ? this.state.autoContinue : undefined,
      budget: nativeHost && this.state.mode === 'chat' ? this.state.budget : undefined,
      path: nativeHost ? this.state.chat.turns.map((t) => t.id) : undefined,
      id: ++this.jobSequence,
      attachment,
      target,
      ...snapshotRequest(this.state, question, this.agent?.(this.state.mode), prior, this.api),
      options: { ...options, power: this.state.power },
      project: !target.id ? this.state.chat.project : undefined,
      replyLength:
        typeof this.state.replyLength === 'string' ? this.state.replyLength : { ...this.state.replyLength },
      question,
      first,
      controller: new AbortController(),
      done,
      resolve,
    }
    if (delivery === 'queue' && this.state.paused) {
      this.update({ draft: '', attachment: undefined, paused: [...this.state.paused, job] })
      return done
    }
    this.analysis?.abort()
    this.jobs.push(job)
    if (this.jobs.length === 1) void this.run(job)
    else if (active) this.update({ draft: '', attachment: undefined })
    else
      this.update({
        draft: '',
        attachment: undefined,
        notice: tr('Вопрос в очереди. Модель ответит после предыдущего запроса.'),
        pending: this.placeholder(job),
      })
    return done
  }
  private async run(job: Job, queued = false) {
    const {
      target,
      options,
      controller: { signal },
    } = job
    const question = withAttachment(job.question, job.attachment)
    const stream = new Answer()
    // Preserve an open disclosure from streaming to completion, but never
    // transfer it to a different reply when an earlier row is removed.
    const rowKey = 'live:' + job.id
    let saved: Saved | undefined
    let completed = false
    let output: FileRef | undefined
    const mode = job.request.selection?.mode
    const local = this.local(target)
    if (queued && missingFile(job, local?.file)) {
      this.pause(target)
      this.patch(target, {
        pending: undefined,
        notice: tr(
          'Файл из предыдущей задачи недоступен или изменился. Уточните цель первого вопроса или удалите его из очереди.',
        ),
      })
      this.advance()
      return
    }
    // Publish the row and clear the input in one snapshot, before waiting for
    // headers. A queued job must never clear the next draft in its branch.
    const destination = { ...target, project: job.project }
    const requestId = nativeHost ? (job.request.requestId ?? newRequestId()) : undefined
    const backedUp = this.recovery?.save(destination, job.question, requestId)
    this.patch(target, {
      ...(!queued && { draft: '', attachment: undefined }),
      notice: backedUp === false ? tr('Не удалось сохранить копию вопроса. Не перезагружайте вкладку.') : '',
      pending: { ...this.placeholder(job), preparing: true, answer: '' },
    })
    try {
      const response = await this.api.send(
        {
          ...target,
          ...options,
          question,
          replyLength: job.replyLength,
          project: target.id ? undefined : job.project,
          ...job.request,
          ...(requestId ? { requestId } : {}),
          ...(job.autoContinue === undefined ? {} : { autoContinue: job.autoContinue }),
          ...(job.budget && { budget: job.budget }),
          ...(job.path ? { path: job.path } : {}),
        },
        signal,
      )
      const pending = {
        rowKey,
        id: 'pending',
        question,
        mode,
        branch: target.branch,
        answer: '',
        model: options.model,
        stream,
      }
      this.patch(target, {
        pending,
      })
      const result = await readAnswer(
        response,
        stream.append,
        stream.meter,
        stream,
        job.request.protocol
          ? { requestId: job.request.requestId, branch: target.branch, mode: job.request.selection.mode }
          : undefined,
      )
      if (!result.saved.turn) throw Error(tr('Ответ прерван.'))
      if (job.request.protocol && target.id && result.saved.id !== target.id) throw new InterruptedTurnError()
      saved = { id: result.saved.id, turn: result.saved.turn }
      this.recovery?.forget(destination)
      if (backedUp === false) this.patch(target, { notice: '' })
      completed = !job.request.protocol || result.saved.execution?.outcome === 'completed'
      this.remember(saved, target.branch, stream.trace())
      const { chat } = this.state
      const turn: Pending = {
        rowKey,
        question,
        model: options.model,
        branch: target.branch,
        id: saved.turn,
        answer: result.answer,
        ...(mode === 'chat' && job.request.protocol ? { replyThinking: job.request.thinking } : {}),
        ...(!job.request.protocol && job.request.replyThinking !== undefined
          ? { replyThinking: job.request.replyThinking }
          : {}),
        ...(result.saved.execution ? { execution: result.saved.execution } : {}),
        ...(result.saved.energy ? { energy: result.saved.energy } : {}),
      }
      if (completed && mode === 'agent' && result.saved.activeFile) {
        const { name, version } = result.saved.activeFile
        output = { name, version }
        fileTurn({ id: saved.id, branch: target.branch }, saved.turn)
        this.patch(target, { file: { ...result.saved.activeFile, source: null, managed: true } })
      } else if (!job.request.protocol && job.request.file && result.saved.file) {
        const base = result.saved.file
        const blocks = [...markdownParts(result.answer.replace(/\r\n/g, '\n'), false)].filter(
          (p) => p.type === 'pre' && p.end !== undefined,
        )
        const proposal = blocks.length === 1 ? blocks[0].value : undefined
        this.patch(target, {
          file: { ...base, proposal: proposal?.trim() && proposal !== base.source ? proposal : undefined },
          notice:
            blocks.length > 1
              ? tr('Выберите нужный блок кнопкой «В файл».')
              : base.version === null && !proposal?.trim()
                ? tr('Файл ещё не создан. Попросите модель вернуть весь код одним блоком.')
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
      const found =
        requestId &&
        !(error instanceof RequestError && error.status > 0) &&
        (await this.confirmed(destination, requestId, question))
      if (found) {
        saved = found.saved
        completed = !signal.aborted && (!found.row.execution || found.row.execution.outcome === 'completed')
        this.recovery?.forget(destination)
        this.writes++
        this.listing++
        this.patch(target, { pending: undefined, notice: tr('Ответ найден в истории.') })
        if (key(this.state.chat) === key(target)) this.update({ chat: found.chat })
        target.id = saved.id
        void this.refresh()
        return
      }
      const local = this.local(target)
      const pending = local?.pending
      const unknown =
        mode === 'agent' &&
        (signal.aborted ||
          error instanceof InterruptedTurnError ||
          (error instanceof RequestError && error.status === 0))
      this.patch(target, {
        uncertain: unknown || local?.uncertain,
        notice: unknown
          ? tr('Результат действия неизвестен.')
          : signal.aborted
            ? tr('Генерация остановлена.')
            : describe(error),
        draft: local?.draft || job.question,
        ...(!local?.draft && !local?.attachment && local?.mode === 'chat' && job.attachment
          ? { attachment: job.attachment }
          : {}),
        pending: pending
          ? {
              ...pending,
              id: 'unsaved',
              preparing: false,
              stream: undefined,
              trace: stream.trace(),
              answer: unknown
                ? tr('Результат неизвестен. Проверьте историю и файл.')
                : (stream.snapshot() || tr('Ответ не получен.')) + ' ' + tr('[не сохранено]'),
            }
          : undefined,
      })
      if (key(this.state.chat) === key(target)) this.onFailure(error)
    } finally {
      stream.finish()
      await this.settle(target, saved)
      this.jobs.shift()
      // Only our own receipt extends the path captured at enqueue time.
      // An intervening terminal write must still cause a conflict.
      if (job.path && saved)
        for (const later of this.jobs) {
          if (later.target === target) later.path = [...job.path, saved.turn]
        }
      if (!completed) this.pause(target)
      if (output) {
        // Bind only explicit dependants to the exact version from this receipt.
        for (const later of this.jobs) {
          const selection = later.request.selection
          if (later.dependsOn !== job.id || selection?.mode !== 'agent') continue
          const intended = actionIntent(later.question)?.name
          if (!intended || intended === output.name) selection.target = output
        }
      }
      const waitingHere = this.jobs.find((j) => key(j.target) === key(target))
      if (waitingHere && waitingHere !== this.jobs[0])
        this.patch(target, { pending: this.placeholder(waitingHere), notice: tr('Вопрос в очереди.') })
      job.resolve(saved)
      this.advance()
      if (!this.jobs.length && completed && saved) void this.afterReply(saved, job)
    }
  }
  private pause(target: Target) {
    const paused = this.jobs.filter((j) => key(j.target) === key(target))
    if (!paused.length) return
    this.jobs = this.jobs.filter((j) => key(j.target) !== key(target))
    this.patch(target, { paused: [...paused, ...(this.local(target)?.paused ?? [])] })
  }
  private advance() {
    while (this.jobs[0]?.editDraft !== undefined) {
      const { target } = this.jobs[0]
      this.pause(target)
      this.patch(target, { pending: undefined, notice: '' })
    }
    const next = this.jobs[0]
    this.update({})
    if (next) void this.run(next, true)
  }
}

export function canContinue(turn: Turn) {
  return (
    (!turn.execution || turn.execution.mode === 'chat') &&
    !!turn.model &&
    turn.answer.length < 63900 &&
    ['manual', 'budget', 'calls', 'context', 'repeat', 'time', 'interrupted'].includes(
      turn.energy?.generation?.stop ?? '',
    )
  )
}
