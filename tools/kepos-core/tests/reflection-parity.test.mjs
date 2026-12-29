import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nativeReflection } from '../../qwen-runner/kepos/core-reflection.mjs'
import { reflectionRequest, prepareReflection } from '../../qwen-runner/kepos/reflection.mjs'

// Repeatable, non-contiguous topic memberships, comparison forks, long UTF-16
// strings, and model answers with both groups and question numbers reversed.
test('240 synthetic trees preserve incremental prompts and classifications', async (t) => {
  let seed = 741
  const pick = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
  let turnCount = 0,
    forkCount = 0
  for (let sample = 0; sample < 240; sample++) {
    const turns = [],
      branches = [],
      active = ['root'],
      topics = []
    const total = 2 + pick(199)
    const savedCount = pick(6)
    for (let i = 0; i < total; i++) {
      let branch = active[pick(active.length)]
      if (i && pick(5) === 2) {
        const turn = turns[pick(i)]
        branch = 'b' + i
        branches.push({ id: branch, parent: turn.branch, at: turn.id, variant: pick(2) === 1 })
        active.push(branch)
        forkCount++
      }
      const id = 'id' + i
      turns.push({ id, branch, question: 'Вопрос 🌱 ' + i + ' ' + 'x'.repeat(pick(500)) })
      if (i !== total - 1 && savedCount && pick(3) > 0) {
        const idx = pick(savedCount)
        ;(topics[idx] ??= { title: 'тема' + idx, turns: [], tags: ['tag' + idx] }).turns.push(id)
      }
    }
    const input = { id: 'a', branches, turns, topics: topics.filter(Boolean) }
    const load = () => structuredClone(input)
    const js = reflectionRequest(load, () => {}, input)
    const native = await nativeReflection(
      prepareReflection(load, () => {}, input),
      t.signal,
    )
    assert.deepEqual(native.messages, js.messages)
    assert.equal(native.pending, js.pending)
    const groups = []
    for (let i = 1; i <= js.pending; i++) {
      const group = pick(8)
      ;(groups[group] ??= {
        title: 'Тема' + group,
        category: 'Электроника',
        questions: [],
      }).questions.unshift(i)
    }
    const raw = JSON.stringify(groups.filter(Boolean).reverse())
    assert.deepEqual(await native.apply(raw), js.apply(raw))
    turnCount += total
  }

  assert.equal(turnCount, 24776)
  assert.equal(forkCount, 4782)
})
