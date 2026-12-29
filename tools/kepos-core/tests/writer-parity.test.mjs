// Use the public synchronous repository for writes. An independent Node
// connection observes only committed data, including the FTS projections.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { history } from '../../qwen-runner/history.mjs'
import { sqliteRepository } from '../../qwen-runner/kepos/sqlite.mjs'
import { conversationRepository } from '../../qwen-runner/kepos/repository.mjs'

const model = 'private-model'
const shared = { layout: 'lines', structure: 'topics' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-writer-'))
  const clients = new Set()
  function close() {
    for (const client of clients) client.close()
    clients.clear()
  }
  t.after(() => {
    close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open(rust = false) {
    const chats = rust ? history(dir, { rust: true }) : history(dir)
    clients.add(chats)
    return chats
  }
  return { dir, open, close }
}

function exercise(t, rust) {
  const { open, close } = fixture(t)
  const writer = open(rust)
  const reader = open()
  const stamp = () => writer.readStamp().revision.split('/')
  const [version, changes] = stamp()
  const { project } = writer.project({ action: 'create', name: 'Шина' })
  writer.project({ action: 'rename', id: project.id, name: 'Стенд' })
  const { id, turn } = writer
    .begin({ model, project: project.id, question: 'Что такое Modbus?', replyThinking: false })
    .finish(
      'Протокол обмена',
      { mode: 'standard', seconds: 1.25, samples: 2 },
      { mode: 'chat', outcome: 'completed' },
    )
  writer.edit('/rename', { id, title: 'Протоколы' })
  const anchor = { id, at: turn, side: 'answer', start: 0, quote: 'Протокол' }
  const { branch } = writer.edit('/branch', { ...anchor, title: 'Кабель' })
  const draft = writer.begin({ id, model, question: 'Черновик' }).finish('Ненужный фрагмент')
  const tip = writer.begin({ id, branch, model, question: 'Интерфейс?' }).finish('Сигнал RS-485')
  const note = writer.edit('/note', { ...anchor, text: 'private-note', marker: 'mint' }).notes[0].id
  writer.edit('/note', { id, note, insight: true })
  writer.ideaRequest(tip).apply(JSON.stringify([{ text: 'Подключение', quote: 'RS-485' }]))
  writer.reflectionRequest({ id }).apply(
    JSON.stringify([
      { title: 'Линия связи', questions: [1, 3], tags: ['private-tag'], category: 'Электроника' },
      { title: 'Наброски', questions: [2] },
    ]),
  )
  const before = reader.sessions()
  assert.equal(before.chats[0].insights, 1)
  assert.equal(reader.search('ненуж фраг')[0].turn, draft.turn)
  writer.edit('/delete-turn', { id, branch: 'root', turn: draft.turn, notes: [], last: false, confirm: true })
  writer.project({ action: 'remove', id: project.id })
  assert.deepEqual(reader.search('ненуж'), [])
  assert.equal(reader.search('СИГН rs')[0].turn, tip.turn)
  const after = reader.sessions()
  assert.equal(after.chats[0].project, undefined)
  assert.deepEqual(after.chats[0].topicSizes, [2])
  const portable = reader.exportTree(id, shared)
  assert.doesNotMatch(JSON.stringify(portable), /private-|execution|energy|insightAt/)
  const copy = writer.importTree(portable)
  assert.deepEqual(reader.exportTree(copy.id, shared), portable)
  writer.edit('/delete', { id: copy.id, confirm: true })
  const temp = writer.saveTemporary([{ model, question: 'Временный', answer: 'Сохранён' }])
  assert.equal(reader.search('времен')[0].id, temp.id)
  writer.edit('/delete', { id: temp.id, confirm: true })
  assert.deepEqual(reader.search('времен'), [])
  // PRAGMA data_version watches other connections, total_changes() this one.
  // A silent fallback to the JS writer must fail even if the contents match.
  const [nextVersion, nextChanges] = stamp()
  if (rust) {
    assert.notEqual(nextVersion, version)
    assert.equal(nextChanges, changes)
  } else assert.notEqual(nextChanges, changes)
  close()
  const reopened = open()
  assert.deepEqual(reopened.sessions(), after)
  const view = reopened.edit('/read', { id, branch })
  const graph = reopened.graph(id, true)
  const hits = reopened.search('RS-485')
  assert.equal(hits.length, 1)
  assert.equal(graph.turns[1].ideas[0].quote, 'RS-485')
  const ids = [project.id, id, turn, branch, draft.turn, tip.turn, note]
  return JSON.parse(
    JSON.stringify({ before, after, portable, view, graph, hits }, (key, value) => {
      if (key === 'createdAt' || key === 'insightAt') {
        assert.ok(Number.isSafeInteger(value) && value > 0)
        return 'time'
      }
      return ids.includes(value) ? 'id-' + ids.indexOf(value) : value
    }),
  )
}

test('Rust and Node writes produce matching chats, portable trees, indexes and search results', (t) => {
  const expected = exercise(t, false)
  assert.deepEqual(exercise(t, true), expected)
})

test('invalid request text cannot interrupt later writes or corrupt earlier UTF-16 metadata', (t) => {
  const { open } = fixture(t)
  const chats = open(true)
  assert.throws(() => chats.project({ action: 'create', name: 'X\ud800' }), /invalid text/)
  assert.throws(() => chats.tasks.forget('\ud800'), /invalid text/)
  const { project } = chats.project({ action: 'create', name: 'A' })
  assert.deepEqual(chats.sessions().projects, [project])
  const { id } = chats.begin({ model, question: 'Вопрос' }).finish('Ответ')
  assert.equal(open().edit('/read', { id }).turns[0].answer, 'Ответ')
})

for (const rust of [false, true]) {
  test(`competing writes preserve metadata, reject stale turns and never revive deletion (rust=${rust})`, (t) => {
    const { open } = fixture(t)
    const chats = open(rust)
    const other = open()
    const { id, turn } = chats.begin({ model, question: 'Старт' }).finish('Тема')
    const pending = () => chats.begin({ model, id, question: 'Продолжение' })
    const first = pending()
    other.edit('/rename', { id, title: 'Новое имя' })
    other.edit('/note', { id, at: turn, side: 'answer', quote: 'Тема', start: 0, text: 'Мысль' })
    first.finish('Ответ')
    const stale = pending()
    other.begin({ model, id, question: 'Следующий' }).finish('Сохранён')
    let published = false
    assert.throws(
      () =>
        stale.finish(() => {
          published = true
          return 'Лишний'
        }),
      /stale/,
    )
    assert.equal(published, false)
    const view = other.edit('/read', { id })
    assert.equal(view.title, 'Новое имя')
    assert.equal(view.notes[0].text, 'Мысль')
    assert.equal(view.turns.length, 3)
    const late = pending()
    other.edit('/delete', { id, confirm: true })
    assert.throws(() => late.finish('Лишний'))
    assert.deepEqual(chats.list(), [])
  })

  test(`a deferred COMMIT failure rolls back chat, index and FTS together (rust=${rust})`, (t) => {
    const { dir, open } = fixture(t)
    const writer = open(rust)
    const { id } = writer.begin({ model, question: 'Основа' }).finish('Сохранено')
    const observer = open()
    const before = observer.sessions()
    const db = new DatabaseSync(join(dir, 'kepos.sqlite'))
    try {
      // Fails only at COMMIT, after the new turn and FTS triggers have run.
      db.exec(`
        CREATE TABLE guard(chat TEXT REFERENCES chats(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER delayed AFTER INSERT ON turns WHEN new.question='Откат' BEGIN
          INSERT INTO guard VALUES ('missing');
        END;
      `)
      const request = writer.begin({ id, model, question: 'Откат' })
      assert.throws(() => request.finish('Фантомная запись'))
      assert.deepEqual(observer.sessions(), before)
      assert.equal(observer.edit('/read', { id }).turns.length, 1)
      assert.deepEqual(observer.search('фантом'), [])
      assert.equal(db.prepare('SELECT count(*) AS n FROM guard').get().n, 0)
      writer.begin({ id, model, question: 'Повтор' }).finish('Восстановлено')
      assert.equal(observer.search('восстан')[0].id, id)
    } finally {
      db.close()
    }
  })
}

test('rewriting migrated chat metadata preserves unpaired UTF-16 and unknown fields', (t) => {
  const { dir, open, close } = fixture(t)
  const id = randomUUID()
  const extra = { value: 'old-\ud800', nested: ['\udfff', '🌱'] }
  const legacy = { id, extra, turns: [{ question: 'Архив', answer: 'Ответ', extra }] }
  writeFileSync(join(dir, id + '.json'), JSON.stringify(legacy))
  const chats = open(true)
  chats.edit('/rename', { id, title: 'Архивная беседа' })
  chats.begin({ id, model, question: 'Добавление' }).finish('Продолжаем')
  close()
  const view = open().edit('/read', { id })
  assert.deepEqual(view.extra, extra)
  assert.deepEqual(view.turns[0].extra, extra)
  assert.equal(view.title, 'Архивная беседа')
  assert.equal(view.turns[1].answer, 'Продолжаем')
})

test('native finish checks the entire inherited path before publication without a host reload', (t) => {
  const { dir, open } = fixture(t)
  const other = open()
  const storage = sqliteRepository(dir, { rust: true })
  t.after(() => storage.close())
  let reads = 0
  const writer = conversationRepository(
    {
      ...storage,
      load(id) {
        reads++
        return storage.load(id)
      },
    },
    randomUUID,
  )
  const { id, turn } = writer.begin({ model, question: 'Origin' }).finish('first')
  assert.equal(reads, 0)
  const { branch } = other.edit('/branch', { id, at: turn, side: 'answer', start: 0, quote: 'first' })
  const pending = writer.begin({ model, id, branch, question: 'Child', replyThinking: true })
  other.begin({ model, id, question: 'New on root' }).finish('later')
  const result = pending.finish(
    () => 'Сохранено',
    { seconds: 3 },
    () => ({ mode: 'chat', outcome: 'completed' }),
  )
  assert.equal(reads, 1)
  const saved = other.edit('/read', { id, branch })
  assert.deepEqual(
    saved.turns.map((t) => t.id),
    [turn, result.turn],
  )
  assert.equal(saved.turns[1].replyThinking, true)
  assert.deepEqual(saved.turns[1].energy, { seconds: 3 })
  assert.deepEqual(saved.turns[1].execution, { mode: 'chat', outcome: 'completed' })
  const stale = writer.begin({ model, id, branch, question: 'Another' })
  other.edit('/delete-turn', { id, branch, turn: result.turn, notes: [], last: false, confirm: true })
  other.begin({ id, branch, model, question: 'Replacement' }).finish('another')
  let published = 0
  const publish = () => {
    published++
    return 'not saved'
  }
  assert.throws(() => stale.finish(publish), /stale/)
  const deleted = writer.begin({ model, id, branch, question: 'Another' })
  other.edit('/delete', { id, branch, confirm: true })
  assert.throws(() => deleted.finish(publish), /branch/)
  const gone = writer.begin({ model, id, question: 'Another' })
  other.edit('/delete', { id, confirm: true })
  assert.throws(() => gone.finish(publish), { code: 'ENOENT' })
  assert.equal(published, 0)
  assert.equal(reads, 4)
  assert.deepEqual(other.list(), [])
})

test('an aborted callback releases its reservation and never publishes an empty chat', (t) => {
  const { open } = fixture(t)
  const writer = open(true)
  const reader = open()
  const first = writer.begin({ model, question: 'first' })
  assert.throws(
    () =>
      first.finish(() => {
        throw Error('abort publication')
      }),
    /abort publication/,
  )
  assert.deepEqual(reader.list(), [])
  const { id } = first.finish('Completed')
  let calls = 0
  assert.throws(
    () =>
      first.finish(() => {
        calls++
        return 'duplicate'
      }),
    /stale/,
  )
  assert.equal(calls, 0)
  assert.equal(reader.edit('/read', { id }).turns.length, 1)
})

test('unsupported historical labels fall back before publication and preserve opaque text', (t) => {
  const { dir, open } = fixture(t)
  const id = randomUUID()
  const legacy = {
    id,
    turns: [{ question: 'Вопрос', answer: 'Ответ' }],
    topics: [{ title: 'Старое', turns: [], tags: [123] }],
  }
  writeFileSync(join(dir, id + '.json'), JSON.stringify(legacy))
  const writer = open(true)
  let calls = 0
  writer.begin({ id, model, question: 'Продолжим' }).finish(() => {
    calls++
    return 'Окончание'
  })
  assert.equal(calls, 1)
  const chat = open().edit('/read', { id })
  assert.equal(chat.turns[1].answer, 'Окончание')
  assert.deepEqual(chat.topics, legacy.topics)
})

for (const rust of [false, true]) {
  test('an exposed prompt snapshot cannot redirect a pending turn (rust=' + rust + ')', (t) => {
    const { open } = fixture(t)
    const writer = open(rust)
    const { id } = writer.begin({ model, question: 'first' }).finish('original')
    const other = writer.begin({ model, question: 'other' }).finish('unrelated')
    const request = writer.prepareTurn({ id, model, question: 'next' })
    request.snapshot.chat.id = other.id
    request.snapshot.turns[0].id = other.turn
    const saved = request.finish('same destination')
    assert.equal(saved.id, id)
    assert.equal(writer.edit('/read', { id }).turns.length, 2)
    assert.equal(writer.edit('/read', { id: other.id }).turns.length, 1)
  })
}

test('duplicate imports are independent and isolated UTF-16 survives the compatibility path', (t) => {
  const { open } = fixture(t)
  const writer = open(true)
  const reader = open()
  for (const answer of ['🌿 文字', 'old \ud800 text']) {
    const doc = {
      format: 'kepos.tree/v2',
      title: 'Сигнал',
      turns: [{ id: 'q1', branch: 'root', question: 'Почему?', answer }],
      branches: [],
      view: { layout: 'lines', structure: 'original' },
    }
    const first = writer.importTree(doc)
    const second = writer.importTree(doc)
    assert.notEqual(first.id, second.id)
    assert.notEqual(reader.graph(first.id).turns[0].id, reader.graph(second.id).turns[0].id)
    assert.deepEqual(reader.exportTree(second.id, shared), doc)
    assert.deepEqual(reader.exportTree(first.id, shared), doc)
  }
})
