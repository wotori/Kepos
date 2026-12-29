// Compare identical local history workloads, never the owner's profile.
// Model inference and database setup are outside the measured intervals.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { history } from '../history.mjs'
import { createHistoryReader } from './core-store.mjs'
import { beginNative } from './core-history.mjs'

const warmup = 2
const samples = 11
const rounds = warmup + samples
const measure = async (work, times, round) => {
  const start = performance.now()
  const result = await work()
  if (round >= warmup) times.push(performance.now() - start)
  return result
}
function median(times) {
  return Number(times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(2))
}

function profile(dir, count, rust) {
  mkdirSync(dir, { mode: 0o700 })
  const seed = history(dir)
  const { id } = seed.begin({ model: 'm', question: 'first' }).finish('first')
  seed.close()
  const db = new DatabaseSync(join(dir, 'kepos.sqlite'))
  let bytes
  try {
    const insert = db.prepare('INSERT INTO turns(chat,position,data) VALUES(?,?,?)')
    const padding = ' '.repeat(300000)
    db.exec('BEGIN')
    for (let i = 1; i < count; i++) {
      insert.run(
        id,
        i,
        JSON.stringify({
          id: 't' + i,
          question: 'Вопрос ' + i,
          answer: padding + 'unique' + i,
          branch: 'root',
        }),
      )
    }
    // Ask both engines to rebuild the navigation index before timing them.
    db.exec("UPDATE chats SET summary=json_remove(summary,'$.directions'); COMMIT")
    bytes = db.prepare('SELECT sum(length(CAST(data as blob))) n FROM turns').get().n
  } finally {
    db.close()
  }
  const client = history(dir, { rust })
  const reader = rust ? createHistoryReader(dir, client) : null
  const begin = [],
    finish = []
  return {
    close() {
      reader?.stop()
      client.close()
    },
    async run(round) {
      const input = { id, model: 'm', question: 'Вопрос ' + round }
      const request = await measure(
        () => (reader ? beginNative(client, input, undefined, reader) : client.begin(input)),
        begin,
        round,
      )
      await measure(() => request.finish('Test final ' + round), finish, round)
      return request.messages
    },
    summary() {
      assert.equal(client.list()[0].questions, count + rounds)
      assert.equal(client.search('final').length, rounds)
      const observer = new DatabaseSync(join(dir, 'kepos.sqlite'))
      try {
        observer.exec("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
      } finally {
        observer.close()
      }
      return {
        engine: rust ? 'Rust' : 'Node',
        initialPairs: count,
        initialBytes: bytes,
        beginMedianMs: median(begin),
        finishMedianMs: median(finish),
      }
    },
  }
}

async function compare(count) {
  const root = mkdtempSync(join(tmpdir(), 'kepos-history-bench-'))
  const clients = []
  try {
    for (const rust of [false, true]) clients.push(profile(join(root, rust ? 'rust' : 'node'), count, rust))
    for (let round = 0; round < rounds; round++) {
      const first = await clients[round % 2].run(round)
      const second = await clients[1 - (round % 2)].run(round)
      assert.deepEqual(first, second)
    }
    return clients.map((c) => c.summary())
  } finally {
    for (const client of clients) client.close()
    rmSync(root, { recursive: true, force: true })
  }
}
console.log(
  'Synthetic history, ' +
    samples +
    ' measured additions per engine after ' +
    warmup +
    ' warm-ups. No model time.',
)
console.table([...(await compare(1)), ...(await compare(100))])
