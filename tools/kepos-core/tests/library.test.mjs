// Compare the actual stored index across the current Rust and browser projections.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { sqliteRepository } from '../../qwen-runner/kepos/sqlite.mjs'
import { indexChat } from '../../qwen-runner/kepos/conversations.mjs'
import { history } from '../../qwen-runner/history.mjs'

const questions = [
  'Как работает Modbus?',
  'а ещё какие есть аналоги протокола?',
  'Чем отличается RS-232 от RS-485?',
  'что такое C++?',
  'What is the difference between HTTP and MQTT?',
  'Why do we use physics in design?',
  'Как сравнить Gemma 4 и Qwen?',
  '什么是人工智能？',
  'Объясни уравнение и производную',
  'Зачем нужен Docker, Git и SQLite?',
  'Расскажи о музыке и философии Эпикура',
  'А как построить сеть датчиков?',
  'Почему \nкак устроена микросхема?',
  '!!!',
  'Как устроен ESP32?',
  'Сравни ПЛК и Arduino',
  'Платон, семья, социология и религия',
  'Напиши скрипт на Python',
  'ликбез 📐 матан/log.ts i2c',
  'проект RS‑485 аналог UART',
  'The quick brown fox',
  'Сочини стих про английский язык',
  'Спорт, финансы, экология и история цивилизации',
  '   ',
  'Чем отличается от RS-232?',
  'о чём это?',
  'сделать обучение локальных моделей',
  'Программирование на C# и Rust',
  '谷歌 C++ / 中文',
  'e\u0301lection abc_def A1-β.γ',
  'прототип микроконтроллера',
]

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-library-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function generate(n) {
  const branches = [],
    turns = [],
    notes = []
  const total = 1 + (n % 23)
  const topics = [
    {
      title: 'Раздел',
      turns: [],
      tags: [' ##  теория  ', '#cafe\u0301', '--', '标签', 'fourth'],
      type: 'сравНение',
      category: ' ## Протоколы ',
    },
  ]
  const chat = { id: n.toString(16).padStart(36, '0'), createdAt: 1700000000000 + n, branches, turns, notes }
  const choice = (k) => questions[(n + k) % questions.length]
  for (let i = 0; i < total; i++) {
    let branch = 'root'
    if (i > 0 && i % 3 !== 1) {
      const index = (n * 31 + i * 7) % i
      const origin = turns[index]
      const quote = ['Modbus', 'Это очень старая цитата', 'Сравнение RS-485', choice(i)][i % 4]
      branch = 'b' + i
      const b = {
        id: branch,
        parent: origin.branch,
        at: origin.id,
        quote,
        title: i % 2 ? quote : 'а как это может работать с Modbus?',
      }
      if (i % 5 === 0) b.titleMode = 'manual'
      if (i % 7 === 0) b.folder = 'b2'
      branches.push(b)
    } else if (i > 1 && n % 2 === 0) branch = branches[0].id
    const id = 't' + i
    turns.push({ id, branch, question: choice(i), answer: 'private-answer', model: 'private-model' })
    if (i % 3 === 0)
      notes.push(
        { id: 's' + i, at: id, insight: true, text: 'private-note' },
        { id: 'r' + i, at: id, insight: true, parent: 's' + i },
      )
    topics[0].turns.push(id)
  }
  if (n % 2 === 0) chat.topics = topics
  if (n % 4 === 0) chat.topics.push({ title: 'Старый тег', turns: [], tags: ['\u0000err', '#!'] })
  if (n % 5 === 0) chat.title = 'Название ' + n
  if (n % 6 === 0) chat.directions = { goals: ['Творчество'], areas: ['Пользовательская'] }
  if (n % 7 === 0) chat.estimatedDate = true
  if (n % 8 === 0) chat.project = 'p'
  return chat
}

test('native import and live saves agree with the web index on 256 multilingual, branching trees', (t) => {
  const dir = profile(t)
  const chats = Array.from({ length: 256 }, (_, i) => generate(i))
  for (const chat of chats) writeFileSync(join(dir, chat.id + '.json'), JSON.stringify(chat))
  const host = history(dir, { rust: true })
  const observer = new DatabaseSync(join(dir, 'kepos.sqlite'), { readOnly: true })
  try {
    const read = observer.prepare('SELECT summary FROM chats WHERE id=?')
    function compare(chat) {
      const raw = read.get(chat.id).summary
      assert.doesNotMatch(raw, /private-answer|private-model|private-note/)
      assert.deepEqual(JSON.parse(raw), JSON.parse(JSON.stringify(indexChat(chat))), chat.id)
    }
    for (const chat of chats) {
      compare(chat)
      chat.title = '测试 ' + chat.id.slice(-3)
      host.edit('/rename', { id: chat.id, title: chat.title })
      compare(chat)
    }
  } finally {
    observer.close()
    host.close()
  }
})

test('one note change cannot touch any turn, fork, topic or FTS row', (t) => {
  const dir = profile(t)
  const host = history(dir, { rust: true })
  const observer = new DatabaseSync(join(dir, 'kepos.sqlite'))
  try {
    const { id, turn } = host.begin({ question: 'Первый', model: 'm' }).finish('Точный ответ')
    const note = { id, at: turn, side: 'answer', start: 0, quote: 'Точный', text: 'Заметка' }
    const { branch } = host.edit('/branch', { ...note, title: 'Ветка' })
    host.begin({ id, branch, question: 'Второй', model: 'm' }).finish('Ответ два')
    const selected = host.edit('/note', note).notes[0].id
    host.edit('/note', { ...note, text: 'Другая' })
    const rows = () => observer.prepare('SELECT rowid, data FROM turns ORDER BY rowid').all()
    const before = rows()
    for (const table of ['turns', 'topics', 'branches'])
      for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
        observer.exec(
          'CREATE TRIGGER forbid_' +
            table +
            action +
            ' BEFORE ' +
            action +
            ' ON ' +
            table +
            " BEGIN SELECT RAISE(ABORT,'unchanged'); END",
        )
      }
    observer.exec(
      "CREATE TRIGGER only_one BEFORE UPDATE ON notes WHEN old.position<>0 BEGIN SELECT RAISE(ABORT,'note'); END",
    )
    host.edit('/note', { id, note: selected, insight: true })
    assert.equal(host.list()[0].insights, 1)
    assert.deepEqual(rows(), before)
    observer.exec("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
    assert.equal(host.search('точн')[0].turn, turn)
  } finally {
    observer.close()
    host.close()
  }
})

test('large turns survive compaction without sending them through the writer pipe or rewriting FTS', (t) => {
  const dir = profile(t)
  const id = 'e'.repeat(36)
  const turns = Array.from({ length: 42 }, (_, n) => ({
    id: 't' + n,
    branch: 'root',
    question: 'Как работает Modbus ' + n + '?',
    answer: '界'.repeat(17000) + n,
    extra: { index: n, measurements: [1.25, 1e-10] },
  }))
  const raw = JSON.stringify({ id, turns })
  assert.ok(Buffer.byteLength(raw) > 2 * 1024 * 1024)
  writeFileSync(join(dir, id + '.json'), raw)
  const host = history(dir, { rust: true })
  const observer = new DatabaseSync(join(dir, 'kepos.sqlite'))
  const frames = []
  const send = Worker.prototype.postMessage
  t.mock.method(Worker.prototype, 'postMessage', function (message, ...rest) {
    if (message?.line) {
      const { command } = JSON.parse(message.line)
      if (command.type === 'commit' && command.change) {
        assert.ok(Buffer.byteLength(message.line) < 2048)
        frames.push(command.change)
      }
    }
    return send.call(this, message, ...rest)
  })
  try {
    const compare = () => {
      const doc = host.edit('/read', { id })
      assert.deepEqual(doc.turns.slice(0, turns.length), turns)
      const { summary } = observer.prepare('SELECT summary FROM chats WHERE id=?').get(id)
      assert.deepEqual(JSON.parse(summary), JSON.parse(JSON.stringify(indexChat(doc))))
    }
    host.edit('/rename', { id, title: 'Серия' })
    compare()
    const ids = () =>
      observer
        .prepare('SELECT rowid FROM turns ORDER BY position')
        .all()
        .map((row) => row.rowid)
    const before = ids()
    observer.exec(
      "CREATE TRIGGER forbid_rewrites BEFORE UPDATE OF data ON turns BEGIN SELECT RAISE(ABORT,'rewritten'); END",
    )
    host.edit('/delete-turn', { id, turn: 't2', branch: 'root', notes: [], last: false, confirm: true })
    turns.splice(2, 1)
    assert.deepEqual(
      ids(),
      before.filter((_, i) => i !== 2),
    )
    compare()
    host.begin({ id, question: 'В чём разница?', model: 'm' }).finish('新答案')
    compare()
    assert.equal(host.search('新答案')[0].id, id)
    assert.equal(host.list()[0].questions, 42)
    assert.deepEqual(
      frames.map((f) => f.type),
      ['edit', 'edit', 'compact'],
    )
    assert.deepEqual(frames[1].edit, {
      type: 'tree',
      branch: 'root',
      operation: { type: 'remove_turn', turn: 't2', notes: [], last: false, confirm: true },
    })
    observer.exec("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
  } finally {
    observer.close()
    host.close()
  }
})

test('a compact row belongs to one chat and one write lock only', (t) => {
  const dir = profile(t)
  const chat = generate(12)
  writeFileSync(join(dir, chat.id + '.json'), JSON.stringify(chat))
  const db = sqliteRepository(dir, { rust: true })
  try {
    const stale = db.transaction(true, () => db.load(chat.id))
    assert.throws(() => db.transaction(true, () => db.save(stale)), /stale/)
    assert.throws(
      () =>
        db.transaction(true, () => {
          const copy = db.load(chat.id)
          copy.id = 'another'
          db.save(copy)
        }),
      /stale/,
    )
    db.transaction(true, () => {
      const doc = db.load(chat.id)
      doc.turns[0].answer = '星'.repeat(750000)
      db.save(doc)
    })
    assert.equal(db.transaction(false, () => db.load(chat.id)).turns[0].answer.length, 750000)
  } finally {
    db.close()
  }
})

test('old topic and tag shapes retain the earlier navigation projection', (t) => {
  const dir = profile(t)
  const chat = generate(6)
  chat.topics[0].tags = [42, 'правильный тег', null]
  writeFileSync(join(dir, chat.id + '.json'), JSON.stringify(chat))
  const host = history(dir, { rust: true })
  try {
    host.edit('/rename', { id: chat.id, title: 'Архив' })
    assert.deepEqual(host.sessions().chats[0].labels.tags, ['правильный тег'])
  } finally {
    host.close()
  }
})
