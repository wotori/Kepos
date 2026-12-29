// Real local HTTP owner, private scanner and SQLite. No repository or model
// belonging to the current user is needed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { conversationServer } from '../../qwen-runner/talk.mjs'

test('local inspection grants only the current branch, streams a sampled review and persists no source', async (t) => {
  const home = mkdtempSync('/tmp/kp-')
  const root = join(home, 'git', 'demo')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'Cargo.toml'), '[package]\nname="change_me"')
  writeFileSync(join(root, 'src', 'main.rs'), 'fn unique_demo() {}')
  const requests = []
  let choice = 'answer'
  const votes = []
  const generate = async (_model, messages, _signal, emit, _limit, _meter, schema) => {
    if (schema?.properties?.focus) {
      _meter.report({ seconds: 1, samples: 1 })
      votes.push(JSON.parse(messages.at(-1).content))
      emit(JSON.stringify({ tool: choice, focus: choice === 'inspect' ? 'network' : '' }))
      return { finishReason: 'stop', energy: { tokens: 8, mode: 'standard', seconds: 0.5, samples: 0 } }
    }
    if (schema?.properties?.tool) {
      emit(JSON.stringify({ tool: 'create' }))
      return { finishReason: 'stop' }
    }
    if (schema?.properties?.source) {
      emit(JSON.stringify({ source: 'local_demo_content' }))
      return { finishReason: 'stop' }
    }
    requests.push(messages)
    emit('Краткий обзор.')
    return { finishReason: 'stop', energy: { tokens: 10, mode: 'standard', seconds: 1, samples: 0 } }
  }
  const memory = { snapshot: async () => ({ rows: [{ id: 'llama' }] }) }
  const app = conversationServer(
    join(home, 'conversations'),
    generate,
    '',
    memory,
    undefined,
    async () => [{ id: 'llama', name: 'test' }],
    null,
    home,
    true,
    true,
  )
  t.after(() => {
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const { origin, hash } = new URL(app.url())
  async function post(route, data) {
    const response = await fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': hash.slice(1), 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
    assert.equal(response.status, 200, route)
    return response
  }
  const selection = { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 }
  async function ask(question, id = '', branch = 'root', mode = selection) {
    const requestId = randomUUID()
    const result = await post('/turn', {
      id,
      branch,
      question,
      selection: mode,
      requestId,
      model: 'llama',
      protocol: 1,
      thinking: false,
    })
    const events = (await result.text())
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
    events.forEach((e, i) => {
      assert.equal(e.seq, i + 1)
      assert.equal(e.requestId, requestId)
    })
    assert.equal(events.at(-1).type, 'result', JSON.stringify(events.at(-1)))
    return { answer: events.map((e) => e.text).join(''), ...events.at(-1) }
  }
  assert.equal((await (await post('/catalog', {})).json()).projectReview, 1)
  const first = await ask('а теперь видишь проект?\n' + root)
  assert.equal(first.execution.operation, 'inspect')
  assert.match(first.answer, /src\/main\.rs/)
  assert.equal(requests.length, 0)
  const report = await ask('просто изучи проект', first.id)
  assert.equal(report.execution.outcome, 'completed')
  assert.match(report.answer, /Краткий обзор/)
  assert.equal(requests.length, 1)
  assert.match(requests[0][1].content, /unique_demo/)
  assert.ok(!JSON.stringify(requests).includes(home))
  const history = await (await post('/read', { id: first.id, branch: 'root' })).json()
  assert.equal(history.turns.length, 2)
  assert.equal(history.turns[1].execution.operation, 'inspect')
  assert.ok(!JSON.stringify(history).includes('unique_demo'))
  const fork = await (
    await post('/branch', {
      id: first.id,
      branch: 'root',
      at: first.turn,
      side: 'question',
      start: 0,
      quote: 'а теперь',
      question: 'изучи проект',
    })
  ).json()
  assert.equal((await ask('изучи проект', first.id, fork.branch)).execution.outcome, 'needs_input')
  assert.equal((await ask('изучи проект')).execution.outcome, 'needs_input')
  assert.equal(requests.length, 1)
  await ask('Изучи проект ' + root, '', 'root', { mode: 'chat' })
  assert.equal(requests.length, 2)
  assert.ok(!JSON.stringify(requests[1]).includes('unique_demo'))
  const theory = await ask('Почему небо голубое?', first.id)
  assert.equal(theory.execution.operation, 'answer')
  assert.equal(theory.energy.tokens, 18)
  assert.equal(votes.length, 1)
  assert.ok(votes[0].recent.includes('просто изучи проект'))
  assert.ok(!JSON.stringify(requests.at(-1)).includes('unique_demo'))
  assert.ok(requests.at(-1).some((m) => m.content === 'просто изучи проект'))
  choice = 'inspect'
  const follow = await ask('А как там устроена сеть?', first.id)
  assert.equal(follow.execution.operation, 'inspect')
  assert.equal(follow.answer, 'Краткий обзор.')
  assert.match(requests.at(-1).at(-1).content, /unique_demo/)
  assert.match(requests.at(-1).at(-1).content, /А как там устроена сеть/)
  assert.ok(!JSON.stringify(votes).includes('unique_demo'))
  const fresh = await ask('Помоги разобраться с архитектурой\n~/git/demo')
  assert.equal(fresh.execution.operation, 'inspect')
  const cross = await ask('А как там устроена сеть?', first.id, fork.branch)
  assert.equal(cross.execution.operation, 'answer')
  assert.equal(votes.length, 3)
  assert.ok(!JSON.stringify(requests.at(-1)).includes('unique_demo'))
  const made = await ask('Создай example.txt без запуска')
  assert.equal(made.execution.operation, 'create')
  const { name, version } = made.activeFile
  choice = 'read_file'
  const file = await ask('Объясни что делает этот файл', made.id, 'root', {
    ...selection,
    target: { name, version },
  })
  assert.equal(file.execution.operation, 'read_file')
  assert.match(requests.at(-1).at(-1).content, /local_demo_content/)
  assert.ok(!JSON.stringify(votes).includes('local_demo_content'))
  choice = 'create'
  const invalid = await ask('А как он устроен?', first.id)
  assert.equal(invalid.execution.operation, 'answer')
  assert.ok(!JSON.stringify(requests.at(-1)).includes('unique_demo'))
})
