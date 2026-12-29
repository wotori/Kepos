// Real SQLite snapshots. Compare wire values, where undefined fields disappear.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../../qwen-runner/history.mjs'
import { createHistoryReader } from '../../qwen-runner/kepos/core-store.mjs'
import { projectGraph } from '../../qwen-runner/kepos/core-graph.mjs'

const wire = (value) => JSON.parse(JSON.stringify(value))

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-store-'))
  let current
  function close() {
    current?.reader.stop()
    current?.chats.close()
    current = undefined
  }
  t.after(() => {
    close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open({ allowFallback = false, rust = false } = {}) {
    close()
    const chats = history(dir, { rust })
    const guarded = { ...chats }
    for (const method of ['sessions', 'list', 'graph', 'edit', 'search', 'exportTree'])
      guarded[method] = () => assert.fail('Unexpected Node fallback: ' + method)
    current = { chats, reader: createHistoryReader(dir, allowFallback ? chats : guarded) }
    return current
  }
  return { dir, open }
}

test('both @kepos/tree examples survive engine switches, reopen, search and removal', async (t) => {
  const { open } = fixture(t)
  for (const name of ['example.tree.json', 'example-v2.tree.json']) {
    const url = new URL('../../qwen-runner/tree/' + name, import.meta.url)
    const doc = JSON.parse(readFileSync(url, 'utf8'))
    const { id } = open({ rust: true }).chats.importTree(doc)
    const legacy = open()
    assert.deepEqual(legacy.chats.exportTree(id, doc.view), doc)
    const copy = legacy.chats.importTree(doc)
    const { reader, chats } = open({ rust: true })
    assert.deepEqual(await reader.exportTree(copy.id, doc.view), doc)
    assert.deepEqual(await reader.exportTree(id, doc.view), doc)
    const ids = (hits) => new Set(hits.map((hit) => hit.id))
    assert.deepEqual(ids(await reader.search('фототропизм')), new Set([id, copy.id]))
    chats.edit('/delete', { id, confirm: true })
    await assert.rejects(reader.exportTree(id), { code: 'ENOENT' })
    assert.deepEqual(ids(await reader.search('фототропизм')), new Set([copy.id]))
    chats.edit('/delete', { id: copy.id, confirm: true })
    assert.deepEqual(open().chats.list(), [])
  }
})

async function compare({ chats, reader }, queries) {
  const same = (actual, expected, label) => assert.deepEqual(wire(actual), wire(expected), label)
  const list = chats.list()
  same(await reader.sessions(), chats.sessions(), 'sessions')
  same(await reader.list(), list, 'list')
  for (const { id, branches } of list) {
    for (const detailed of [false, true])
      same(await reader.graph(id, detailed), chats.graph(id, detailed), 'graph ' + detailed)
    for (const branch of ['root', ...branches.map((b) => b.id)]) {
      const request = { id, branch }
      same(await reader.read(request), chats.edit('/read', request), 'read ' + branch)
    }
  }
  for (const query of queries) same(await reader.search(query), chats.search(query), 'search ' + query)
}

test('legacy import, mixed projects and committed deletion survive reopening without reimport', async (t) => {
  const { dir, open } = fixture(t)
  const id = randomUUID()
  const project = { id: randomUUID(), name: 'Проект из архива' }
  writeFileSync(join(dir, 'projects'), JSON.stringify([project]))
  const legacy = {
    id,
    project: project.id,
    extra: { revision: 3, flags: [true, null, { origin: 'private-legacy' }] },
    turns: [
      {
        question: 'Что такое Modbus?',
        answer: 'Протокол обмена',
        ideas: [],
        execution: { target: 'private-path' },
      },
      { branch: 'old', question: 'А где он применяется?', answer: 'В автоматике' },
    ],
    branches: [
      { id: 'old', parent: 'root', at: 't0', title: 'Протокол', side: 'answer', start: 0, quote: 'Протокол' },
    ],
  }
  writeFileSync(join(dir, id + '.json'), JSON.stringify(legacy))
  const db = open()
  const { chats, reader } = db
  const next = chats.project({ action: 'create', name: 'Второй проект' }).project
  chats.begin({ model: 'test', project: next.id, question: 'Датчик Modbus' }).finish('Новый протокол')
  const queries = ['MODBUS', 'проток обмен', 'датч', 'автома']
  await compare(db, queries)
  assert.equal((await reader.search('MODBUS')).length, 2)
  assert.doesNotMatch(JSON.stringify(chats.exportTree(id)), /private-|estimatedDate|project/)
  chats.project({ action: 'remove', id: project.id })
  await compare(db, queries)
  assert.equal((await reader.list()).find((c) => c.id === id).project, project.id)
  assert.ok(!('project' in (await reader.sessions()).chats.find((c) => c.id === id)))
  chats.edit('/delete', { id, confirm: true })
  const reopened = open()
  await compare(reopened, queries)
  assert.equal((await reopened.reader.list()).length, 1)
  assert.deepEqual(await reopened.reader.search('автома'), [])
})

test('interleaved forks, annotations, topic details and FTS stay consistent after pruning a pair', async (t) => {
  const { open } = fixture(t)
  const { chats } = open()
  const model = 'private-model'
  const { id, turn } = chats
    .begin({ model, question: 'Порт RS-485', replyThinking: false })
    .finish(
      'Сигнал 🌱 ' + 'по витой паре '.repeat(30),
      { mode: 'standard', seconds: 2.5, samples: 1, stats: { tokens: 123 } },
      { mode: 'agent', outcome: 'completed', operation: 'edit', check: 'passed' },
    )
  const add = (question, answer, branch = 'root') =>
    chats.begin({ id, model, branch, question }).finish(answer).turn
  const anchor = (at, quote, branch = 'root') => ({ id, branch, at, quote, side: 'answer', start: 0 })
  const fork = (at, quote, branch) => chats.edit('/branch', anchor(at, quote, branch)).branch
  const wireBranch = fork(turn, 'Сигнал')
  const cable = add('Как подключить?', 'Кабель', wireBranch)
  const remove = add('Черновик', 'Устаревший фрагмент')
  const child = fork(cable, 'Кабель', wireBranch)
  add('Сечение?', 'Зависит от длины', child)
  fork(turn, 'Сигнал', child) // empty fork filed under child, anchored on root
  add('Экранировка?', 'Помехи', wireBranch)
  const note = anchor(cable, 'Кабель', wireBranch)
  const parent = chats.edit('/note', { ...note, text: 'private-note', marker: 'mint' }).notes[0].id
  chats.edit('/note', { ...note, parent, text: 'private-insight', insight: true })
  chats.ideaRequest({ id, turn }).apply(JSON.stringify([{ text: 'Передача', quote: 'витой паре' }]))
  chats.reflectionRequest({ id }).apply(
    JSON.stringify([
      { title: 'Линия связи', questions: [1, 2, 4, 5], category: 'Электроника', tags: ['private-tag'] },
      { title: 'Черновые записи', questions: [3] },
    ]),
  )
  const db = open()
  const queries = ['RS-485', 'КАБЕЛ', 'устар фраг', 'помех', 'private', '" OR *', '…']
  await compare(db, queries)
  const compact = await db.reader.graph(id)
  assert.doesNotMatch(JSON.stringify(compact), /private-|topics|ideas/)
  const shared = db.chats.exportTree(id, { layout: 'lines', structure: 'topics' })
  for (const view of [undefined, shared.view, { layout: 'crown', structure: 'original' }])
    assert.deepEqual(await db.reader.exportTree(id, view), db.chats.exportTree(id, view))
  await assert.rejects(db.reader.exportTree(id, { layout: 'bad', structure: 'original' }))
  assert.deepEqual(await db.reader.exportTree(id), db.chats.exportTree(id))
  assert.equal(shared.turns[0].ideas[0].text, 'Передача')
  assert.doesNotMatch(JSON.stringify(shared), /private-|execution|energy|replyThinking|treeShape|insightAt/)
  assert.equal((await db.reader.search('устар фраг'))[0].turn, remove)
  db.chats.edit('/delete-turn', { id, branch: 'root', turn: remove, notes: [], last: false, confirm: true })
  await compare(db, queries)
  assert.deepEqual(await db.reader.search('устар фраг'), [])
  assert.equal((await db.reader.graph(id, true)).topics.length, 1)
})

test('a lone UTF-16 surrogate preserved in legacy metadata remains readable', async (t) => {
  const { dir, open } = fixture(t)
  const id = randomUUID()
  const legacy = { id, extra: { value: 'old-\ud800' }, turns: [{ question: 'Архив', answer: 'Да' }] }
  writeFileSync(join(dir, id + '.json'), JSON.stringify(legacy))
  const { chats, reader } = open({ allowFallback: true })
  assert.deepEqual(wire(await reader.read({ id })), wire(chats.edit('/read', { id })))
  const graph = await reader.graph(id, true, t.signal, projectGraph)
  assert.deepEqual(graph.treeShape.nodes, [[0, null, 0, 0]])
})
