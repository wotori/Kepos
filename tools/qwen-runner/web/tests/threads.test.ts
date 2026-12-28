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
