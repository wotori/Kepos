import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ownerApi, type DialogueRecord } from '../src/api/owner'
import { RequestError } from '../src/api/transport'
import { dialogueMarkdown, dialogueSnapshot } from '../src/owner/dialogueArchive'

const id = 'private-archive-id'
const topic = 'Городские сады'
const created = Date.UTC(2026, 0, 1)
const participants = [
  { name: 'Хуа', role: 'Садовник', goal: 'Защитить деревья', preview: 'private-goal-preview' },
  { name: 'Ада', role: 'Архитектор' },
]
function page(first: number, last: number, count: number) {
  return {
    id,
    topic,
    seed: 33,
    created,
    updated: created + count,
    count,
    scene: { setting: 'Площадь', participants, token: 'private-token' },
    more: first > 1,
    session: 'private-session',
    turns: Array.from({ length: last - first + 1 }, (_, index) => {
      const number = first + index
      const accent = (number - 1) % 2
      return {
        number,
        at: created + number,
        elapsedMs: 120,
        model: 'ollama:fixture',
        policy: 'scene-v2',
        context: { recent: number > 1 ? [number - 1] : [], recalled: [], preview: 'private-context' },
        thinking: number === 2,
        fallback: number === 2,
        attempt: 0,
        cue: number === 2 ? 'А зимой?' : null,
        preview: 'private-reasoning',
        card: {
          topic,
          title: participants[accent].name,
          accent,
          body: 'Реплика ' + number,
          source: 'Диалог',
          durationSecs: 20,
          preview: 'private-card',
        },
      }
    }),
  } satisfies DialogueRecord & { session: string; scene: { token: string } }
}

test('snapshot walks all older pages, pins the initial count, exports only portable fields', async (t) => {
  const pages = [page(132, 259, 259), page(4, 131, 260), page(1, 3, 262)]
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()))
  const doc = await dialogueSnapshot(ownerApi('private-key'), id, new AbortController().signal)
  assert.deepEqual(
    fetch.mock.calls.map(({ arguments: [path, init] }) => {
      assert.equal(path, '/art/dialogues')
      return JSON.parse(String(init?.body))
    }),
    [
      { action: 'read', id },
      { action: 'read', id, before: 132 },
      { action: 'read', id, before: 4 },
    ],
  )
  assert.equal(doc.format, 'kepos.dialogue')
  assert.equal(doc.version, 1)
  assert.equal(doc.count, 259)
  assert.equal(doc.updated, created + 259)
  assert.deepEqual(
    doc.turns.map((t) => t.number),
    Array.from({ length: 259 }, (_, index) => index + 1),
  )
  assert.equal(doc.turns[1].cue, 'А зимой?')
  assert.equal(doc.scene.participants[0].goal, 'Защитить деревья')
  assert.doesNotMatch(JSON.stringify(doc), /private|preview|token|session/)
  const text = dialogueMarkdown(doc)
  assert.doesNotMatch(text, /private/)
  for (const entry of [
    topic,
    'Хуа',
    'Ада',
    'Площадь',
    'Садовник',
    'Защитить деревья',
    'Реплика 259',
    '120 ms',
    '2026-01-01T00:00:00.002Z',
    'model=ollama:fixture',
    'policy=scene-v2',
    'thinking=true',
    'fallback=true',
    'recent=1',
    'attempt=0',
  ])
    assert.ok(text.includes(entry), entry)
  assert.ok(text.indexOf('Реплика 1') < text.indexOf('А зимой?'))
  assert.ok(text.indexOf('А зимой?') < text.indexOf('Реплика 2'))
})

test('dialogue exports preserve plain text, but Markdown cannot embed raw images or HTML tags', async (t) => {
  const source = page(1, 1, 1)
  const body = '![image](https://example.test/1) <img src=2>'
  source.turns[0].card.body = body
  t.mock.method(globalThis, 'fetch', async () => Response.json(source))
  const doc = await dialogueSnapshot(ownerApi('test'), id, new AbortController().signal)
  assert.equal(doc.turns[0].card.body, body)
  assert.doesNotMatch(dialogueMarkdown(doc), /!\[image\]|(?<!\\)<img/)
})

test('a stale, mixed or incomplete page never becomes a download', async (t) => {
  let pages: DialogueRecord[]
  t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()))
  for (const corrupt of [
    { ...page(1, 2, 4), id: 'different' },
    { ...page(1, 2, 4), seed: 45 },
    { ...page(1, 2, 4), more: true },
    page(2, 3, 4),
    page(1, 1, 4),
    page(3, 2, 4),
  ]) {
    pages = [page(3, 4, 4), corrupt]
    await assert.rejects(dialogueSnapshot(ownerApi('test'), id, new AbortController().signal), /Не удалось/)
  }
})

test('aborting stops pagination and removal by another tab fails the whole export', async (t) => {
  const controller = new AbortController()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) controller.abort()
    return calls < 3 ? Response.json(page(3, 4, 4)) : new Response(null, { status: 410 })
  })
  await assert.rejects(dialogueSnapshot(ownerApi('test'), id, controller.signal), { name: 'AbortError' })
  assert.equal(calls, 1)
  await assert.rejects(
    dialogueSnapshot(ownerApi('test'), id, new AbortController().signal),
    (e) => e instanceof RequestError && e.status === 410,
  )
})
