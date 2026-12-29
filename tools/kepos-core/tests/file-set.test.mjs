// The same owner workflow with and without the release Rust binary. Only
// inference is scripted. Multi-file approval and static checks stay on the host.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { history } from '../../qwen-runner/history.mjs'
import { bindCore, CoreTransportError } from '../../qwen-runner/kepos/core-transport.mjs'
import { stageNativeSet } from '../../qwen-runner/kepos/core-batch.mjs'
import { fileReview } from '../../qwen-runner/kepos/file-review.mjs'
import { prepareFileSet } from '../../qwen-runner/kepos/file-set.mjs'
import { taskBudget } from '../../qwen-runner/kepos/task-budget.mjs'

const names = ['theme.json', 'labels.json']
const selection = { mode: 'agent', strategy: 'repair', maxRepairs: 1, checkSeconds: 1 }
const question = 'Создай тему и словарь подписей'
const request = () => ({
  protocol: 1,
  requestId: randomUUID(),
  id: '',
  branch: 'root',
  model: 'llama',
  question,
  thinking: false,
  selection,
})
const files = { fileSet: () => ({ entries: names.map((name) => ({ name, source: null })) }) }

for (const rust of [false, true]) {
  test((rust ? 'Rust' : 'JS') + ' drafts preserve owner approvals, progress and shared usage', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'kepos-core-set-'))
    const calls = []
    const progress = []
    const invalid = '{"label":"private-draft"'
    let token
    async function generate(_model, messages, _signal, emit, _limit, _meter, { properties }) {
      if (properties.names) {
        emit(JSON.stringify({ names }))
      } else {
        const request = JSON.parse(messages.at(-1).content)
        calls.push(request)
        const source = request.file === names[0] ? '{}' : request.diagnostic ? invalid + '}' : invalid
        emit(JSON.stringify({ source }))
        // Poll while the generator is still running, after its first chunk.
        progress.push(await post({ action: 'progress', token }))
      }
      return { finishReason: 'stop', usage: { input: 20, output: 10, estimated: false } }
    }
    const app = conversationServer(dir, generate, '', {}, undefined, async () => [], null, dir, true, rust)
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    t.after(async () => {
      app.stop()
      const closed = new Promise((resolve) => app.server.close(resolve))
      app.server.closeAllConnections()
      await closed
      rmSync(dir, { recursive: true, force: true })
    })
    const { origin, hash } = new URL(app.url())
    async function post(data, status = 200, route = '/file-set') {
      const res = await fetch(origin + route, {
        method: 'POST',
        headers: { Origin: origin, 'X-Session': hash.slice(1) },
        body: JSON.stringify(data),
      })
      const body = await res.json()
      assert.equal(res.status, status, body.error)
      return body
    }
    await post({ action: 'plan', request: { ...request(), rust: !rust } }, 400)
    const plan = await post({ action: 'plan', request: request() })
    token = plan.token
    const prepare = { action: 'prepare', names: plan.names, token }
    await post(prepare, 400)
    assert.equal(calls.length, 0)
    const staged = await post({ ...prepare, confirm: true })
    assert.deepEqual(
      calls.map((item) => item.file),
      [...names, names[1]],
    )
    assert.equal(calls[2].source, invalid)
    assert.match(calls[2].diagnostic, /labels.json.*JSON/)
    for (const { stage } of progress) {
      assert.ok(stage)
      assert.equal(stage.startsWith('Rust ·'), rust)
    }
    assert.doesNotMatch(JSON.stringify(progress), /private-draft/)
    assert.deepEqual(
      progress.map((event) => event.usage.calls),
      [2, 3, 4],
    )
    const { output, parts, repairs } = staged.usage
    assert.deepEqual({ output, parts, repairs }, { output: 40, parts: 3, repairs: 1 })
    assert.equal(staged.preview.files[1].after, invalid + '}')
    assert.notEqual(staged.token, token)
    const publish = { action: 'publish', token: staged.token, confirm: true }
    await post({ ...publish, confirm: false }, 400)
    assert.equal(existsSync(join(dir, 'files')), false)
    const saved = await post(publish)
    await post(publish, 409)
    assert.equal(readFileSync(join(dir, 'files', saved.id, 'root', names[1]), 'utf8'), invalid + '}')
    const chat = await post({ id: saved.id, branch: 'root' }, 200, '/read')
    assert.deepEqual(chat.turns[0].execution, {
      mode: 'agent',
      outcome: 'completed',
      operation: 'files',
      check: 'skipped',
    })
    assert.doesNotMatch(JSON.stringify(chat), /private-draft/)
  })
}

test('Rust drafts cannot reset call or repair limits between files', async () => {
  for (const maxCalls of [2, 12]) {
    const budget = taskBudget({
      model: 'llama',
      maxCalls,
      async generate(_model, messages, _signal, emit) {
        const { diagnostic } = JSON.parse(messages.at(-1).content)
        emit(JSON.stringify({ source: diagnostic ? '{}' : '{' }))
      },
    })
    await assert.rejects(
      prepareFileSet({ data: { question, selection }, names, files, budget, rust: true }),
      maxCalls === 2 ? /лимит вызовов/ : /labels.json.*JSON/,
    )
    assert.equal(budget.snapshot().calls, maxCalls === 2 ? 2 : 3)
  }
})

test('review reports trusted Rust diagnostics and hides raw output and provider errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-core-review-'))
  const chats = history(dir)
  t.after(() => {
    chats.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const [failure, expected] of [
    [undefined, /Модель не вернула корректный файл/],
    [new CoreTransportError(), /Проверьте сборку Rust/],
    [Object.assign(Error('private-provider'), { name: 'GenerationError' }), /Не удалось подготовить файлы/],
  ]) {
    const { signal } = new AbortController()
    const review = fileReview({
      files,
      chats,
      shutdown: signal,
      rust: true,
      async generate(_model, _messages, _signal, emit) {
        if (failure) throw failure
        emit('{"source":"private-text","path":"private-name"}')
      },
    })
    const plan = await review.handle({ action: 'plan', request: request(), names }, signal)
    assert.equal(plan.status, 200)
    const prepare = { action: 'prepare', token: plan.body.token, names, confirm: true }
    const result = await review.handle(prepare, signal)
    assert.equal(result.status, 400)
    assert.match(result.error, expected)
    assert.doesNotMatch(result.error, /private-/)
    assert.equal((await review.handle(prepare, signal)).status, 409)
  }
})

test('Rust detects unchanged and cyclic sets before repeating inspection or using the remaining calls', async () => {
  for (const drafts of [
    ['{}', '{"private":', '{"private":'],
    ['{}', '{"private":', '[', '{"private":'],
  ]) {
    const stages = []
    let calls = 0
    const budget = taskBudget({
      model: 'llama',
      async generate(_model, _messages, _signal, emit) {
        emit(JSON.stringify({ source: drafts[calls++] }))
      },
    })
    await assert.rejects(
      prepareFileSet({
        data: { question, selection: { ...selection, maxRepairs: 5 } },
        names,
        files,
        budget,
        rust: true,
        emit: ({ stage }) => stages.push(stage),
      }),
      (error) => {
        assert.match(error.message, /labels.json.*JSON.*повторила/)
        assert.doesNotMatch(error.message, /private/)
        return true
      },
    )
    assert.equal(calls, drafts.length)
    assert.equal(stages.filter((s) => s === 'Проверяю набор файлов').length, calls - 2)
  }
})

test('the owner checks the binding, every proposal and the receipt before releasing a preview', async () => {
  for (const fault of [
    'opening',
    'order',
    'replay',
    'member',
    'publish',
    'early',
    'count',
    'repairs',
    'outcome',
    'none',
  ]) {
    const events = []
    const propose = (seq, step) => ({ type: 'propose', seq, step })
    const member = (seq, index) => propose(seq, { draft_member: { index, repair: false } })
    const receipt = { type: 'review_receipt', seq: 5, count: 2, repairs: 0, outcome: 'ready', publish: false }
    const replies = [
      propose(1, fault === 'opening' ? 'verify_set' : 'bind_set'),
      member(2, fault === 'member' ? 1 : 0),
      member(fault === 'replay' ? 2 : 3, 1),
      fault === 'early' ? { ...receipt, seq: 4 } : propose(4, 'verify_set'),
      {
        ...receipt,
        ...{
          publish: { publish: true },
          count: { count: 3 },
          repairs: { repairs: 1 },
          outcome: { outcome: 'exhausted' },
        }[fault],
      },
    ]
    const host = {
      withCore: (_signal, use) =>
        use((event) => {
          events.push(event)
          return replies.shift()
        }),
    }
    let bound = false,
      drafts = 0,
      checks = 0
    const run = bindCore(
      host,
      stageNativeSet,
    )({
      budget: taskBudget({ model: 'llama' }),
      names,
      agent: selection,
      retries: 1,
      bind() {
        bound = true
        const rows = files.fileSet().entries
        return fault === 'order' ? rows.reverse() : rows
      },
      draft(row) {
        drafts++
        row.after = 'private'
      },
      inspect() {
        checks++
        return ['ok']
      },
    })
    if (fault === 'none') assert.deepEqual(await run, ['ok'])
    else await assert.rejects(run, CoreTransportError)
    assert.equal(bound, fault !== 'opening')
    assert.equal(drafts, ['opening', 'order', 'member'].includes(fault) ? 0 : fault === 'replay' ? 1 : 2)
    assert.equal(checks, drafts === 2 && fault !== 'early' ? 1 : 0)
    assert.doesNotMatch(JSON.stringify(events), /theme|labels|private/)
  }
})
