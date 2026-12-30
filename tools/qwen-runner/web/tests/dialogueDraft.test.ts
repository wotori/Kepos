import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  blankDraft,
  cleanScene,
  parseScene,
  resizeCast,
  sceneIssue,
  validTopic,
} from '../src/owner/dialogueScene'

test('a blank dialogue requires a topic and distinct named roles, not a setting or goals', () => {
  const draft = blankDraft()
  assert.equal(draft.scene.participants.length, 2)
  assert.ok(sceneIssue(draft.scene))
  assert.equal(validTopic(draft.topic), false)
  assert.equal(validTopic('  '), false)
  assert.equal(validTopic('Добро\u0000'), false)
  assert.equal(validTopic('я'.repeat(81)), false)
  assert.equal(validTopic('Что считать открытием?'), true)

  const [a, b] = draft.scene.participants
  a.name = 'Ян'
  a.role = 'Химик'
  b.role = 'Историк'
  b.name = 'ян'
  assert.ok(sceneIssue(cleanScene(draft.scene)))
  b.name = 'Лея'
  assert.equal(sceneIssue(cleanScene(draft.scene)), undefined)
  assert.equal(blankDraft().scene.participants[0].name, '')
})

test('shrinking a draft omits hidden roles from exports and preserves them for re-expansion', () => {
  const full = resizeCast(blankDraft(), 4)
  full.topic = 'Как поставить опыт?'
  full.scene.setting = 'У доски'
  full.scene.participants = ['Ян', 'Лея', 'Лев', 'Ада'].map((name, i) => ({
    name,
    role: 'Роль ' + i,
    goal: 'Цель ' + i,
  }))
  const pair = resizeCast(full, 2)
  assert.equal(pair.topic, full.topic)
  const json = JSON.stringify(cleanScene(pair.scene))
  assert.doesNotMatch(json, /Ада|Лев|Цель 2|Цель 3|reserve/)
  assert.equal(parseScene(json).participants.length, 2)
  const trio = resizeCast(pair, 3)
  assert.deepEqual(trio.scene.participants, full.scene.participants.slice(0, 3))
  assert.deepEqual(resizeCast(trio, 4).scene, full.scene)
  assert.equal(pair.scene.participants.length, 2)
})
