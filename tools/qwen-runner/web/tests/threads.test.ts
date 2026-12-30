import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Threads, empty } from '../src/state/threads'
import { ownerApi } from '../src/api/owner'

function pendingRequests() {
  const pending: Array<(data: object) => void> = []
  const fetch: typeof globalThis.fetch = () =>
    new Promise<Response>((resolve) => {
      pending.push((data) => resolve(Response.json(data)))
    })
  return { fetch, pending }
}

test('late reads, including after New, cannot replace the active conversation', async (t) => {
  const { fetch, pending } = pendingRequests()
  t.mock.method(globalThis, 'fetch', fetch)
  const state = new Threads(ownerApi('test'))
  const a = { ...empty(), id: 'a' },
    b = { ...empty(), id: 'b' }
  const first = state.open(a)
  const second = state.open(b)
  pending[1](b)
  await second
  state.type('current')
  pending[0](a)
  await first
  assert.equal(state.snapshot().chat.id, 'b')
  assert.equal(state.snapshot().draft, 'current')
  const third = state.open(a)
  state.fresh()
  pending[2](a)
  await third
  assert.equal(state.snapshot().chat.id, '')
})

test('typing during a slow chat switch keeps the draft with its original new conversation', async (t) => {
  const { fetch, pending } = pendingRequests()
  t.mock.method(globalThis, 'fetch', fetch)
  const state = new Threads(ownerApi('test'))
  const chat = { ...empty(), id: 'existing' }
  const loading = state.open(chat)
  state.type('private draft')
  pending[0](chat)
  await loading
  assert.equal(state.snapshot().draft, '')
  state.fresh()
  assert.equal(state.snapshot().draft, 'private draft')
})

test('stale sidebar results cannot resurrect deleted conversations or drafts', async (t) => {
  const { fetch, pending } = pendingRequests()
  t.mock.method(globalThis, 'fetch', fetch)
  const state = new Threads(ownerApi('test'))
  const chat = { ...empty(), id: 'a' }
  const open = state.open(chat)
  pending[0](chat)
  await open
  state.type('private')
  const before = state.refresh()
  const after = state.refresh()
  pending[2]({ chats: [] })
  await after
  pending[1]({ chats: [{ id: 'a', label: 'old', branches: [] }] })
  await before
  assert.deepEqual(state.snapshot().chats, [])
  assert.equal(state.snapshot().chat.id, '')
  const restored = state.open(chat)
  pending[3](chat)
  await restored
  assert.equal(state.snapshot().draft, '')
})

test('HTTP failure before a stream preserves a newer draft and suppresses double submit', async (t) => {
  let fail!: (response: Response) => void
  const post = t.mock.method(
    globalThis,
    'fetch',
    () =>
      new Promise<Response>((resolve) => {
        fail = resolve
      }),
  )
  const state = new Threads(ownerApi('test'))
  state.type('first')
  const options = { model: 'llama', allowMultiple: false }
  const sending = state.send(options)
  state.send(options)
  state.type('next')
  fail(Response.json({}, { status: 409 }))
  await sending
  assert.equal(post.mock.calls.length, 1)
  assert.equal(state.snapshot().draft, 'next')
  assert.match(state.snapshot().notice, /занята/)
  assert.equal(state.snapshot().busy, false)
})

test('a burst before HTTP headers pauses on failure without losing later questions or a draft', async (t) => {
  let release!: (response: Response) => void
  const post = t.mock.method(
    globalThis,
    'fetch',
    () =>
      new Promise<Response>((resolve) => {
        release = resolve
      }),
  )
  const threads = new Threads(ownerApi('test'))
  const opts = { model: 'llama', allowMultiple: false }
  threads.type('first')
  const first = threads.send(opts)
  assert.equal(threads.snapshot().draft, '')
  threads.type('second')
  const second = threads.send(opts, 'queue')
  threads.type('third')
  const third = threads.send(opts, 'queue')
  threads.type('typing')
  assert.deepEqual(threads.snapshot().activity, ['root'])
  assert.deepEqual(
    threads.waiting().map((item) => item.question),
    ['second', 'third'],
  )
  release(Response.json({}, { status: 409 }))
  await first
  assert.equal(threads.snapshot().busy, false)
  assert.equal(threads.snapshot().draft, 'typing')
  assert.equal(threads.snapshot().paused?.length, 2)
  threads.removeWaiting(threads.waiting()[0].id)
  assert.equal(await second, undefined)
  assert.equal(threads.waiting()[0].question, 'third')
  threads.removeWaiting(threads.waiting()[0].id)
  assert.equal(await third, undefined)
  assert.equal(threads.snapshot().paused, undefined)
  assert.equal(post.mock.calls.length, 1)
})

test('saving a temporary chat parks the unsent draft of an ordinary new chat in its project', async (t) => {
  const { fetch, pending } = pendingRequests()
  t.mock.method(globalThis, 'fetch', fetch)
  const state = new Threads(ownerApi('test'))
  state.fresh('work')
  state.type('ordinary draft')
  const saved = { ...empty(), id: 'new' }
  const visiting = state.openSavedTemporary(saved, 'next question')
  pending[0](saved)
  assert.ok(await visiting)
  assert.equal(state.snapshot().draft, 'next question')
  state.fresh()
  assert.equal(state.snapshot().draft, '')
  state.fresh('work')
  assert.equal(state.snapshot().draft, 'ordinary draft')
})

const opts = { model: 'llama', allowMultiple: false }
const agentPrefs = { strategy: 'repair' as const, checkSeconds: 2, maxRepairs: 1, thinking: true }
const baseFile = { name: 'timer.py', version: 'a'.repeat(64) }
const file = { ...baseFile, command: 'python3 timer.py', managed: true, source: null }

// Hold each stream independently. A completed result with a negative outcome
// still has a chat and turn ID and must be kept in the feed.
async function ownerFixture(t: import('node:test').TestContext, profiles = false) {
  const calls: import('../src/api/owner').SendRequest[] = []
  const pending: Array<(extra?: object | null) => void> = []
  const prefs: import('../src/api/owner').AgentSettings = { ...agentPrefs }
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body))
    if (path === '/catalog')
      return Response.json({
        turnProtocol: 1,
        agentAvailable: true,
        core: profiles
          ? {
              version: 1,
              engine: 'rust',
              context: true,
              tools: true,
              recovery: true,
              gameProbe: false,
              editProfiles: true,
              draftProfiles: true,
              editMemory: true,
              editVariants: ['classic-v1', 'precise-v1', 'memory-v1', 'plan-v1'],
            }
          : undefined,
      })
    if (path === '/sessions') return Response.json({ chats: [{ id: 'one', branches: [{ id: 'child' }] }] })
    if (path === '/read') return Response.json({ ...empty(), id: data.id, branch: data.branch })
    if (path === '/branch') return Response.json({ ...empty(), id: data.id, branch: 'child' })
    if (path === '/title') return Response.json({})
    assert.ok(path === '/turn' || path === '/send')
    const turn = 't' + calls.push(data)
    return new Promise<Response>((resolve) => {
      pending.push((extra = {}) => {
        const receipt = { id: 'one', branch: data.branch, turn }
        const result =
          path === '/send'
            ? receipt
            : {
                ...receipt,
                seq: 1,
                type: 'result',
                requestId: data.requestId,
                execution: { mode: 'chat', outcome: 'completed' },
                ...extra,
              }
        resolve(new Response(extra === null ? '' : JSON.stringify(result) + '\n'))
      })
    })
  })
  const api = ownerApi('test')
  await api.call('/catalog')
  const threads = new Threads(api, undefined, () => prefs)
  return { threads, calls, pending, prefs }
}

test('the draft hands off to a single live row before headers and never disappears between snapshots', async (t) => {
  const { threads, pending } = await ownerFixture(t)
  threads.type('Первый вопрос')
  const snapshots = [threads.snapshot()]
  const unsubscribe = threads.subscribe(() => snapshots.push(threads.snapshot()))
  const first = threads.send(opts)
  const row = threads.snapshot().pending
  assert.ok(row?.preparing)
  assert.equal(threads.snapshot().draft, '')
  threads.type('Второй вопрос')
  const second = threads.send(opts, 'queue')
  threads.type('Следующий черновик')
  pending[0]()
  await first
  assert.equal(threads.snapshot().pending?.question, 'Второй вопрос')
  assert.equal(threads.snapshot().draft, 'Следующий черновик')
  pending[1]()
  await second
  unsubscribe()
  for (const { chat, draft, pending } of snapshots) {
    const copies = [draft, pending?.question, ...chat.turns.map((t) => t.question)]
    assert.equal(copies.filter((question) => question === 'Первый вопрос').length, 1)
    if (pending?.question === 'Первый вопрос') assert.equal(pending.rowKey, row.rowKey)
  }
  assert.equal(threads.snapshot().draft, 'Следующий черновик')
  assert.equal(threads.snapshot().chat.turns.length, 2)
})

test('moving an idle branch head keeps its placeholder, model, and draft with the right job', async (t) => {
  const { threads, pending, calls } = await ownerFixture(t)
  await threads.open({ id: 'one', branch: 'root' })
  threads.type('running')
  const first = threads.send(opts)
  await threads.open({ id: 'one', branch: 'child' })
  threads.type('remove')
  const removed = threads.send(opts, 'queue')
  threads.type('child')
  const next = threads.send({ ...opts, model: 'other' }, 'queue')
  threads.type('draft')
  const [a, b] = threads.waiting()
  threads.moveWaiting(b.id, -1)
  assert.equal(threads.snapshot().pending?.question, 'child')
  threads.draftWaiting(b.id, 'updated')
  assert.equal(threads.saveWaiting(b.id), '')
  assert.equal(threads.snapshot().pending?.question, 'updated')
  threads.moveWaiting(a.id, -1)
  threads.removeWaiting(a.id)
  assert.equal(await removed, undefined)
  assert.equal(threads.snapshot().pending?.question, 'updated')
  pending[0]()
  await first
  assert.equal(calls[1].model, 'other')
  assert.equal(calls[1].question, 'updated')
  assert.equal(calls[1].branch, 'child')
  pending[1]()
  await next
  assert.equal(threads.snapshot().draft, 'draft')
})

test('waiting agent actions preserve file dependencies and reject target changes', async (t) => {
  const { threads, pending } = await ownerFixture(t)
  threads.type('running')
  const first = threads.send(opts)
  threads.setMode('agent')
  threads.type('Создай скрипт timer.py')
  threads.send(opts, 'queue')
  threads.type('Исправь код')
  threads.send(opts, 'queue')
  const [create, edit] = threads.waiting()
  assert.equal(edit.dependsOn, create.id)
  threads.moveWaiting(edit.id, -1)
  assert.equal(threads.waiting()[0].id, create.id)
  threads.draftWaiting(create.id, 'Создай файл other.py')
  assert.match(threads.saveWaiting(create.id), /другого файла/)
  assert.equal(threads.waiting()[0].question, 'Создай скрипт timer.py')
  threads.removeWaiting(edit.id)
  threads.removeWaiting(create.id)
  pending[0]()
  await first
})

test('mode, draft and file scope belong to the branch while a fork starts in Chat', async (t) => {
  const { threads, calls, pending } = await ownerFixture(t)
  const root = { id: 'one', branch: 'root' }
  await threads.open(root)
  assert.equal(threads.snapshot().mode, 'chat')
  threads.setMode('agent')
  threads.type('parent')
  threads.attach(file)
  const editor = threads.capture({ at: 'old', quote: 'abc', start: 0, side: 'answer' })
  await editor.fork('Создай файл here.py', opts, new AbortController().signal)
  assert.equal(calls.length, 1)
  assert.equal(threads.snapshot().mode, 'chat')
  assert.equal(threads.snapshot().file, undefined)
  assert.deepEqual(calls[0].selection, { mode: 'chat' })
  pending[0]()
  await new Promise((resolve) => setImmediate(resolve))
  await threads.open(root)
  assert.equal(threads.snapshot().mode, 'agent')
  assert.equal(threads.snapshot().draft, 'parent')
  assert.deepEqual(threads.snapshot().file, file)
  threads.fresh()
  assert.equal(threads.snapshot().mode, 'chat')
  assert.equal(threads.snapshot().draft, '')
})

test('instant replies are independent of agent plans and longer budgets never re-enable thinking', async (t) => {
  const { threads, prefs } = await ownerFixture(t)
  threads.type('Вопрос')
  const request = () => threads.taskRequest('ollama:local', false)
  assert.equal(prefs.thinking, true)
  assert.equal(request().thinking, false)
  threads.setReplyLength('detailed')
  assert.equal(request().thinking, false)
  threads.setChatThinking(true)
  assert.equal(request().thinking, true)
  threads.setReplyLength({ mode: 'auto', tokens: 1023 })
  threads.setChatThinking(true)
  assert.equal(request().thinking, false)
  threads.setReplyLength({ mode: 'auto', tokens: 1024 })
  assert.equal(request().thinking, false)
  threads.setChatThinking(true)
  assert.equal(request().thinking, true)
  threads.setPower('eco')
  threads.setPower('standard')
  assert.equal(request().thinking, false)
  threads.setMode('agent')
  assert.equal(request().thinking, true)
})

test('queued modes and settings are snapshots; only an explicit agent follow-up gets the file receipt', async (t) => {
  const { threads, calls, pending, prefs } = await ownerFixture(t, true)
  prefs.editProfile = 'precise-v1'
  prefs.draftProfile = 'compact-v1'
  threads.setMode('agent')
  threads.type('Создай скрипт timer.py')
  const first = threads.send(opts)
  threads.setMode('chat')
  threads.type('Объясни алгоритм')
  threads.setChatThinking(true)
  const next = threads.send(opts, 'queue')
  threads.setMode('agent')
  threads.setPower('eco')
  prefs.editProfile = 'plan-v1'
  threads.type('Исправь код')
  const edit = threads.send({ ...opts, model: 'other' }, 'queue')
  threads.setMode('chat')
  threads.setPower('standard')
  prefs.thinking = false
  prefs.maxRepairs = 3
  prefs.editProfile = 'classic-v1'
  prefs.draftProfile = 'classic-v1'
  pending[0]({
    activeFile: { ...baseFile, command: 'private' },
    execution: { mode: 'agent', outcome: 'completed', operation: 'create' },
  })
  await first
  assert.deepEqual(calls[1].selection, { mode: 'chat' })
  assert.equal(calls[1].thinking, true)
  assert.equal(calls[1].id, 'one')
  assert.doesNotMatch(JSON.stringify(calls[1]), /timer\.py|activeFile|private/)
  pending[1]()
  await next
  assert.deepEqual(calls[2].selection, {
    mode: 'agent',
    strategy: 'repair',
    maxRepairs: 1,
    checkSeconds: 2,
    editProfile: 'plan-v1',
    draftProfile: 'compact-v1',
    target: baseFile,
  })
  assert.equal(calls[2].thinking, true)
  assert.equal(calls[2].power, 'eco')
  assert.equal(calls[2].model, 'other')
  assert.equal(new Set(calls.map((c) => c.requestId)).size, 3)
  pending[2]({
    activeFile: { ...baseFile, version: 'b'.repeat(64) },
    execution: { mode: 'agent', outcome: 'completed', operation: 'edit' },
  })
  await edit
  assert.equal(threads.snapshot().mode, 'chat')
  assert.deepEqual(
    threads.snapshot().chat.turns.map((t) => t.execution?.mode),
    ['agent', 'chat', 'agent'],
  )
})

test('saved failure pauses this branch and a missing predecessor cannot silently select another file', async (t) => {
  const { threads, calls, pending } = await ownerFixture(t)
  threads.setMode('agent')
  threads.type('Создай скрипт timer.py')
  const first = threads.send(opts)
  threads.type('Исправь файл')
  const edit = threads.send(opts, 'queue')
  threads.setMode('chat')
  threads.type('Следующий вопрос')
  const next = threads.send(opts, 'queue')
  pending[0]({ execution: { mode: 'agent', outcome: 'failed', operation: 'create' } })
  await first
  assert.equal(threads.snapshot().chat.turns[0].execution?.outcome, 'failed')
  assert.equal(threads.snapshot().paused?.length, 2)
  threads.attach({ ...file, name: 'other.py' })
  threads.resume()
  assert.equal(calls.length, 1)
  assert.equal(threads.firstNeedsFile(), true)
  threads.clarifyFirst()
  assert.equal(await edit, undefined)
  assert.equal(threads.snapshot().draft, 'Исправь файл')
  threads.resume()
  assert.deepEqual(calls[1].selection, { mode: 'chat' })
  pending[1]()
  await next
})

test('manual review is an explicit legacy request and cannot be promoted by toggling the mode', async (t) => {
  const { threads, calls, pending } = await ownerFixture(t)
  threads.setMode('agent')
  threads.attach({ ...file, managed: false })
  threads.setMode('agent')
  assert.equal(threads.snapshot().mode, 'chat')
  threads.type('Исправь')
  const review = threads.send(opts)
  assert.equal(calls[0].protocol, undefined)
  assert.deepEqual(calls[0].file, baseFile)
  pending[0]()
  await review
})

test('missing terminal event blocks further agent actions pending a manual result check', async (t) => {
  const { threads, calls, pending } = await ownerFixture(t)
  threads.setMode('agent')
  threads.type('Создай скрипт timer.py')
  const first = threads.send(opts)
  pending[0](null)
  await first
  assert.equal(threads.snapshot().uncertain, true)
  assert.equal(threads.send(opts), undefined)
  assert.equal(calls.length, 1)
  threads.acknowledgeResult()
  assert.equal(threads.snapshot().uncertain, false)
  assert.equal(calls.length, 1)
})

test('stopping a waiting branch keeps its remaining questions paused while another branch finishes', async (t) => {
  const { threads, calls, pending } = await ownerFixture(t)
  await threads.open({ id: 'one', branch: 'root' })
  threads.type('Объясни алгоритм')
  const first = threads.send(opts)
  await threads.open({ id: 'one', branch: 'child' })
  threads.type('С чего начать?')
  const cancelled = threads.send(opts)
  threads.setMode('agent')
  threads.type('Создай скрипт timer.py')
  const later = threads.send(opts, 'queue')
  threads.stop()
  assert.equal(await cancelled, undefined)
  assert.equal(threads.snapshot().draft, 'С чего начать?')
  assert.equal(threads.snapshot().paused?.length, 1)
  pending[0]()
  await first
  assert.equal(calls.length, 1)
  threads.resume()
  assert.equal(calls[1].branch, 'child')
  assert.equal(calls[1].selection?.mode, 'agent')
  pending[1]({ execution: { mode: 'agent', outcome: 'needs_input' } })
  await later
})

test('queued edit pauses for a different file version instead of silently adopting it', async (t) => {
  const { threads, calls, pending } = await ownerFixture(t)
  threads.attach(file)
  threads.type('Объясни алгоритм')
  const first = threads.send(opts)
  threads.setMode('agent')
  threads.type('Исправь файл timer.py')
  const edit = threads.send(opts, 'queue')
  threads.attach({ ...file, version: 'b'.repeat(64) })
  pending[0]()
  await first
  assert.equal(calls.length, 1)
  assert.equal(threads.firstNeedsFile(), true)
  threads.resume()
  assert.equal(calls.length, 1)
  threads.removeWaiting(threads.waiting()[0].id)
  assert.equal(await edit, undefined)
})
