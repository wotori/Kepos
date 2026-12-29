// Monitor only. No queue scheduler, model or live history.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bindCore, CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'
import { observeJobs } from '../../qwen-runner/kepos/job-monitor.mjs'

const updatedAt = 1700000000000
const row = {
  state: 'running',
  updatedAt,
  pending: 0,
  question: 'local question',
  model: 'local model',
  mode: 'agent',
  id: 'chat',
  branch: 'child',
  turn: 'saved',
  execution: JSON.stringify({ mode: 'agent', outcome: 'needs_input' }),
}
const linked = { state: 'needs_input', index: 0, linked: true }

function mockObservation(reply) {
  return bindCore({ withCore: (_signal, use) => use((event) => reply(event)) }, observeJobs)
}

test('only lifecycle facts reach the core, and only the host can supply a link', async (t) => {
  const observe = mockObservation((event) => {
    assert.deepEqual(event, {
      type: 'observe',
      rows: [{ state: 'running', pending: false, committed: 'needs_input', updatedAt }],
    })
    return {
      type: 'observed',
      entries: [{ ...linked, id: 'other', branch: 'root', turn: 'other', question: 'other' }],
    }
  })
  const { jobs } = await observe({ monitor: () => [row] }, t.signal)
  assert.deepEqual(jobs, [
    {
      question: row.question,
      model: row.model,
      mode: 'agent',
      updatedAt,
      state: 'needs_input',
      id: 'chat',
      branch: 'child',
      turn: 'saved',
    },
  ])
})

test('observer never returns a stale link or a result from another mode', async (t) => {
  let snapshot = [row]
  const observe = mockObservation(() => {
    snapshot = []
    return { type: 'observed', entries: [linked] }
  })
  assert.deepEqual(await observe({ monitor: () => snapshot }, t.signal), { jobs: [] })
  const { jobs } = await observeJobs(
    { monitor: () => [{ ...row, mode: 'chat', state: 'completed' }] },
    t.signal,
  )
  assert.equal(jobs[0].state, 'unknown')
  assert.equal('turn' in jobs[0], false)
})

test('invalid projections, duplicates, unsafe indices and unverified receipts cannot add links', async (t) => {
  for (const entries of [
    [{ ...linked, linked: false }],
    [{ ...linked, index: 1 }],
    [linked, linked],
    [],
    [{ ...linked, state: 'completed' }],
  ]) {
    const observe = mockObservation(() => ({ type: 'observed', entries }))
    const monitor = () => (entries.length === 2 ? [row, row] : [row])
    await assert.rejects(observe({ monitor }, t.signal), CoreTransportError)
  }
  const observe = mockObservation(() => ({ type: 'observed', entries: [linked] }))
  await assert.rejects(
    observe({ monitor: () => [{ ...row, execution: null }] }, t.signal),
    CoreTransportError,
  )
})

test('journal changing on both observations asks for a refresh instead of looping', async (t) => {
  let reads = 0
  const monitor = () => [{ ...row, updatedAt: updatedAt + reads++ }]
  const result = await observeJobs({ monitor }, t.signal)
  assert.equal(result.status, 503)
  assert.equal('jobs' in result, false)
  assert.equal(reads, 3)
})
