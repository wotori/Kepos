import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createRoom } from '../examples/space-host.mjs'

const local = new URL('../target/debug/kepos-npc', import.meta.url)
const binary = fileURLToPath(
  existsSync(local) ? local : new URL('../../target/debug/kepos-npc', import.meta.url),
)
const scene = JSON.parse(await readFile(new URL('../examples/scene.json', import.meta.url), 'utf8'))
const choice = JSON.stringify({ target: 1, action: 'help', reply: 'Подержи фонарь.' })

test('a provider decision survives a game server restart', async (t) => {
  const room = await createRoom({ binary, scene, infer: async () => choice })
  t.after(() => room.dispose())
  const { revision, event } = await room.turn(0)
  assert.equal(revision, 1)
  const snapshot = await room.save()
  room.dispose()
  const restored = await createRoom({
    binary,
    snapshot,
    infer: async ({ user }) => {
      const view = JSON.parse(user)
      assert.deepEqual(view.recent, [event])
      assert.equal(view.others[0].trust, event.interaction.trust)
      return JSON.stringify({ target: 0, action: 'ask', reply: 'Зачем?' })
    },
  })
  t.after(() => restored.dispose())
  assert.equal((await restored.turn(1)).revision, 2)
})

test('player input invalidates an in-flight response and errors never spend a turn', async (t) => {
  const started = Promise.withResolvers()
  const answer = Promise.withResolvers()
  const room = await createRoom({
    binary,
    scene,
    infer: async ({ user }) => {
      if (JSON.parse(user).stimulus === 'timeout') throw new Error('timeout')
      started.resolve()
      return answer.promise
    },
  })
  t.after(() => room.dispose())
  await assert.rejects(room.turn(0, 'timeout'), /timeout/)
  const pending = room.turn(0)
  await started.promise
  const player = await room.observe(1, 0, 'press', 'Поторопись!')
  answer.resolve(choice)
  await assert.rejects(pending, /Stale/)
  assert.equal(player.revision, 1)
  assert.deepEqual(JSON.parse(await room.save()).recent, [player.event])
})
