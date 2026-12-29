import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { history } from '../../qwen-runner/history.mjs'
import { parseIdeas } from '../../qwen-runner/kepos/ideas.mjs'

function profile(t, answer) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-ideas-'))
  const host = history(dir, { rust: true })
  const reader = history(dir)
  const db = new DatabaseSync(join(dir, 'kepos.sqlite'))
  t.after(() => {
    db.close()
    reader.close()
    host.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const data = host.begin({ model: 'fake', question: 'private-input' }).finish(answer)
  return { host, reader, db, data }
}

test('one bounded edit publishes source-ordered ideas, retaining notes, other messages and search', (t) => {
  const answer = '🌱 想法 **Связь** marker ' + 'x'.repeat(9000) + 'private-tail'
  const { host, reader, db, data } = profile(t, answer)
  const { id, turn } = data
  const frames = []
  const send = Worker.prototype.postMessage
  t.mock.method(Worker.prototype, 'postMessage', function (message, ...rest) {
    if (message?.line) {
      const { command } = JSON.parse(message.line)
      if (command.type === 'commit' && command.change) frames.push(command.change)
    }
    return send.call(this, message, ...rest)
  })
  const job = host.ideaRequest(data)
  assert.equal(job.messages[1].content, answer.slice(0, 8000))
  const other = reader.ideaRequest(data)
  reader.begin({ id, model: 'fake', question: 'private-other' }).finish('private-sibling')
  reader.edit('/note', { id, at: turn, side: 'answer', start: 3, quote: '想法', text: 'private-note' })
  db.prepare("UPDATE turns SET data=json_set(data,'$.custom',json(?)) WHERE id=?").run(
    '{"future":true}',
    turn,
  )
  const raw =
    '```JSON\n' +
    JSON.stringify({
      ideas: [
        false,
        { text: '标题', quote: '**Связь**', start: 9000 },
        { text: 'miss', quote: 'private-tail' },
        { text: 'First\n idea', quote: ' 想法 ' },
      ],
    }) +
    '\n```'
  const expected = { ideas: parseIdeas(raw, job.messages[1].content) }
  assert.deepEqual(job.apply(raw), expected)
  assert.equal(frames.length, 1)
  const [{ type, edit }] = frames
  assert.equal(type, 'edit')
  assert.deepEqual(edit, { type: 'ideas', turn, source: answer.slice(0, 8000), raw })
  assert.doesNotMatch(JSON.stringify(frames), /private-other|private-sibling|private-input|private-note/)
  assert.deepEqual(other.apply('[]'), expected)
  assert.deepEqual(host.ideaRequest(data), expected)
  assert.equal(reader.graph(id, true).turns[0].ideas[0].text, 'private-note')
  assert.equal(reader.graph(id, true).turns.length, 2)
  assert.deepEqual(JSON.parse(db.prepare('SELECT data FROM turns WHERE id=?').get(turn).data).custom, {
    future: true,
  })
  assert.equal(reader.search('marker')[0].turn, turn)
  db.exec("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
})

test('failed extraction can retry, empty results persist and deletion never revives a chat', (t) => {
  const { host, reader, data } = profile(t, 'a'.repeat(7999) + '🌱hidden')
  const one = host.ideaRequest(data),
    two = host.ideaRequest(data)
  assert.equal(one.messages[1].content.length, 7999)
  assert.deepEqual(one.messages, reader.ideaRequest(data).messages)
  for (const raw of ['nonsense', '{}', '[{"text":"x","quote":"hidden"}]']) {
    assert.throws(() => one.apply(raw))
    assert.equal(reader.graph(data.id, true).turns[0].analyzed, false)
  }
  assert.deepEqual(one.apply('[]'), { ideas: [] })
  assert.deepEqual(two.apply('broken'), { ideas: [] })
  assert.deepEqual(reader.ideaRequest(data), { ideas: [] })
  const next = reader.begin({ id: data.id, model: 'fake', question: 'More' }).finish('answer')
  const delayed = host.ideaRequest(next)
  reader.edit('/delete', { id: data.id, confirm: true })
  assert.throws(() => delayed.apply('[]'), { code: 'ENOENT' })
  assert.deepEqual(host.list(), [])
})

test('same prefix and turn ID cannot hide an answer changed during extraction', (t) => {
  const prefix = 'x'.repeat(8000)
  const { host, db, data } = profile(t, prefix + 'A')
  const job = host.ideaRequest(data)
  db.prepare("UPDATE turns SET data=json_set(data,'$.answer',?) WHERE id=?").run(prefix + 'B', data.turn)
  assert.throws(() => job.apply('[]'), /stale/)
  assert.equal(host.graph(data.id, true).turns[0].analyzed, false)
})

test('legacy unpaired UTF-16 in an answer survives the compatibility path', (t) => {
  const { host, reader, data } = profile(t, 'x\ud800quote')
  const raw = '[{"text":"ok","quote":"quote"}]'
  const result = host.ideaRequest(data).apply(raw)
  assert.equal(result.ideas[0].start, 2)
  assert.deepEqual(reader.ideaRequest(data), result)
  assert.equal(reader.graph(data.id, true).turns[0].preview, 'x\ud800quote')
})
