// No inference or personal history. Both clients use a single temporary owner.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { boot } from './fixtures/boot.mjs'
import { browser } from './fixtures/browser.mjs'

const cwd = fileURLToPath(new URL('../../../', import.meta.url))
const bin = join(cwd, 'tools/kepos-core/target/release')
test('model commands share the running owner and can release only a confirmed resident', async t => {
  const home = mkdtempSync('/tmp/kp-')
  const owner = await browser(home, () => assert.fail('unexpected inference'))
  t.after(async () => {
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  })
  owner.resident()
  // Keep the mock provider's event loop free while the CLI calls its owner.
  async function run(action, model, expected = 0) {
    const child = spawn(join(bin, 'kepos-native'), [action], {
      env: { HOME: home, PATH: '', MODEL: model },
    })
    let text = ''
    child.stdout.on('data', chunk => { text += chunk })
    assert.deepEqual(await once(child, 'close'), [expected, null])
    return text
  }
  assert.match(await run('memory'), /ollama:fixture/)
  await run('unload', '', 1)
  await run('unload', 'ollama:incorrect', 1)
  assert.deepEqual(owner.releases, [])
  assert.match(await run('unload', 'ollama:fixture'), /Выгружена/)
  assert.deepEqual(owner.releases, ['ollama:fixture'])
  assert.doesNotMatch(await run('memory'), /ollama:fixture/)
})
function launch(t, name, args, home) {
  const child = spawn(join(bin, name), args, {
    cwd,
    env: { HOME: home, PATH: '' },
  })
  const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null) child.kill()
    await closed
  })
  const next = async () => {
    const { value } = await stream.next()
    assert.ok(value, 'expected a private protocol frame')
    return JSON.parse(value)
  }
  return { child, next, closed }
}

// Install a fixed v1 database from the previous host, including a queued
// request and an ambiguous two-file publication. No prior executable needed.
function prior(dir) {
  const file = join(dir,'kepos.sqlite')
  writeFileSync(file, '', {mode:0o600})
  const db = new DatabaseSync(file)
  db.exec(readFileSync(new URL('./fixtures/profile-v1.sql',import.meta.url),'utf8'))
  return db
}

test('one profile lease across two processes, terminal-first startup and crashes', { timeout: 20000 }, async (t) => {
  const home = mkdtempSync('/tmp/kp-')
  const profile = join(home, 'Library/Application Support/QwenRunner')
  const dir = join(profile, 'conversations')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const terminal = () => launch(t, 'kepos-native', ['bridge'], home)
  async function sessions(peer) {
    peer.child.stdin.write('{"route":"/sessions","data":{}}\n')
    return (await peer.next()).body
  }
  const idle = terminal()
  assert.deepEqual(await idle.next(), { owner: 0, transport: 'native' })
  assert.deepEqual((await sessions(idle)).chats, [])
  const calls = []
  const running = await boot(home, calls)
  t.after(() => running.stop())
  assert.equal((await sessions(idle)).status, 423)
  const rejected = launch(t, 'kepos-web-host', ['--pipe'], home)
  assert.equal((await rejected.closed)[0], 1)
  const { id } = await running.submit('', 'root', 'once')
  await running.stop(true)
  const native = launch(t, 'kepos-web-host', ['--pipe'], home)
  await native.next()
  const duplicate = launch(t, 'kepos-web-host', ['--pipe'], home)
  assert.equal((await duplicate.closed)[0], 1)
  const linked = terminal()
  assert.deepEqual(await linked.next(), { owner: 1, transport: 'native' })
  assert.equal((await sessions(linked)).chats[0].id, id)
  native.child.kill('SIGKILL')
  await native.closed
  await linked.closed
  assert.equal((await sessions(idle)).chats[0].id, id)
  assert.deepEqual(calls, ['once'])
})

test('a standalone terminal observes mixed jobs without replaying or exposing tool authority', async (t) => {
  const home = mkdtempSync('/tmp/kp-')
  const dir = join(home, 'Library/Application Support/QwenRunner/conversations')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const db = prior(dir)
  db.exec('DELETE FROM owner_jobs; DELETE FROM owner_receipts')
  const updatedAt = Date.now()
  for (const [order, mode] of ['agent', 'chat'].entries()) {
    const requestId = randomUUID()
    db.prepare('INSERT INTO owner_jobs VALUES(?,?)').run(requestId,JSON.stringify({
      requestId, id: '', branch: 'root', seq: 0, order, createdAt: updatedAt, updatedAt,
      request: { requestId, id: '', branch: 'root', model: 'llama', question: mode,
        selection: { mode }, file: 'private' },
      path: [], log: [{ message: 'private' }], state: order ? 'queued' : 'completed',
    }))
  }
  db.close()
  const cli = launch(t, 'kepos-native', ['bridge'], home)
  assert.equal((await cli.next()).owner, 0)
  cli.child.stdin.write('{"route":"/jobs","data":{"action":"list"}}\n')
  assert.deepEqual((await cli.next()).body.jobs, [
    { question: 'chat', model: 'llama', mode: 'chat', state: 'queued', updatedAt },
    { question: 'agent', model: 'llama', mode: 'agent', state: 'unknown', updatedAt },
  ])
})

test('a linked lease cannot bootstrap the owner', async (t) => {
  const home = mkdtempSync('/tmp/kp-')
  const dir = join(home, 'Library/Application Support/QwenRunner/conversations')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const target = join(home, 'empty')
  writeFileSync(target, '', { mode: 0o600 })
  symlinkSync(target, join(dir, '.owner.lock'))
  const native = launch(t, 'kepos-web-host', ['--pipe'], home)
  assert.equal((await native.closed)[0], 1)
  assert.equal(existsSync(join(dir, 'kepos.sqlite')), false)
})

test(
  'loopback host enforces tab access and shares the pinned owner with the terminal',
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync('/tmp/kp-')
    const dir = join(home, 'Library/Application Support/QwenRunner/conversations')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    t.after(() => rmSync(home, { force: true, recursive: true }))
    const previous = prior(dir)
    const { request:requestData, path:[turn] } = JSON.parse(previous.prepare('SELECT data FROM owner_jobs').get().data)
    const {requestId,id} = requestData
    const interrupted = previous.prepare('SELECT request FROM owner_receipts').get().request
    previous.close()
    mkdirSync(join(dir, 'files', id, 'root'), { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'files', id, 'root', 'hello.txt'), 'private')
    const host = launch(t, 'kepos-web-host', ['--pipe'], home)
    const { origin, hash, hostname } = new URL((await host.next()).url)
    assert.equal(hostname, '127.0.0.1')
    assert.ok(/^#[a-f0-9]{64}$/.test(hash))
    const headers = { 'X-Session': hash.slice(1), Origin: origin }
    const post = (path, data = {}, override = {}) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { ...headers, ...override },
        body: JSON.stringify(data),
      })
    const index = await fetch(origin)
    assert.equal(index.headers.get('cache-control'), 'no-store')
    assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    const html = await index.text()
    assert.ok(html.includes('data-native="true"') && !html.includes(hash.slice(1)))
    for (const [, path] of html.matchAll(/(?:src|href)="(\/[^"]+)"/g))
      assert.equal((await fetch(origin + path)).status, 200)
    assert.equal((await fetch(origin + '/sessions')).status, 404)
    assert.equal((await fetch(origin + '/assets/secret.sqlite')).status, 404)
    const diagram = await fetch(origin + '/diagram')
    assert.equal(diagram.status, 200)
    const policy = diagram.headers.get('content-security-policy')
    assert.match(policy, /sandbox allow-scripts;/)
    assert.ok(policy.includes('frame-ancestors ' + origin) && !policy.includes('allow-same-origin'))
    assert.ok(!(await diagram.text()).includes(hash.slice(1)))
    assert.equal((await fetch(origin + '/diagram.js')).status, 200)
    assert.equal((await fetch(origin + '/mermaid/secret.js')).status, 404)
    assert.equal((await post('/session', {}, { Origin: 'null' })).status, 403)
    assert.equal((await post('/session')).status, 200)
    assert.equal((await post('/voice/status', {}, { 'X-Session': '' })).status, 403)
    assert.deepEqual(await (await post('/voice/status')).json(), { available: false })
    assert.equal((await post('/voice', { pcm: 'AAAA' })).status, 400)
    assert.equal((await post('/voice', { pcm: 'A'.repeat(320000) })).status, 503)
    assert.equal((await post('/voice', { pcm: 'A'.repeat(320000) }, { Origin: 'null' })).status, 403)
    assert.equal((await post('/sessions', { pcm: 'A'.repeat(320000) })).status, 413)
    for (const override of [{ 'X-Session': '' }, { Origin: 'null' }, { Origin: origin + '.invalid' }])
      assert.equal((await post('/sessions', {}, override)).status, 403)
    const wrong = request(origin + '/sessions', {
      headers: { ...headers, Host: 'wrong.invalid' },
      method: 'POST',
    })
    const result = once(wrong, 'response')
    wrong.end('{}')
    const [rejected] = await result
    assert.equal(rejected.statusCode, 403)
    rejected.resume()
    for (const path of ['/queue-chat', '/file', '/unload', '/sessions?override'])
      assert.equal((await post(path)).status, 403)
    for (const path of ['/delete', '/delete-turn', '/tree/import', '/tree/export', '/title', '/ideas', '/reflect', '/temporary']) {
      assert.equal((await post(path, {}, { 'X-Session': '' })).status, 403)
      assert.equal((await post(path, {})).status, 400)
    }
    assert.equal((await post('/turn', {})).status, 400)
    for (const path of ['/settings', '/release', '/load', '/start']) {
      assert.equal((await post(path, {}, { 'X-Session': '' })).status, 403)
      assert.equal((await post(path, { command: 'ignored' })).status, 400)
    }
    const models = join(home, 'Test models')
    mkdirSync(models)
    writeFileSync(join(models, 'fixture.gguf'), 'GGUF')
    writeFileSync(join(models, 'fixture-lora.gguf'), 'GGUF')
    writeFileSync(join(models, 'empty.gguf'), '')
    symlinkSync(join(models, 'fixture.gguf'), join(models, 'link.gguf'))
    const settings = await (await post('/settings', { roots: ['~/Test models', models] })).json()
    assert.deepEqual(settings.roots, [models])
    assert.deepEqual(settings.models.map((m) => m.name), ['fixture'])
    assert.equal((await post('/settings', { roots: ['/'] })).status, 400)
    assert.equal((await post('/settings', { roots: ['/tmp/../'] })).status, 400)
    assert.deepEqual((await (await post('/settings')).json()).roots, [models])
    assert.equal((await post('/load', { id: join(models, 'fixture.gguf') })).status, 400)
    assert.equal((await post('/release', { id: 'llama', key: 'stale', confirm: false })).status, 400)
    const catalog = await (await post('/catalog')).json()
    assert.equal(catalog.attachments.version, 1)
    const upload = { question: 'read', path: [], model: 'ollama:fixture',
      attachment: { kind: 'image', data: 'A'.repeat(320000) } }
    assert.equal((await post('/send', upload, { 'X-Session': '' })).status, 403)
    assert.equal((await post('/send', upload)).status, 400)
    assert.equal((await post('/turn', upload)).status, 413)
    assert.equal((await post('/send', { ...upload, attachment: { kind: 'text', data: 'dGVzdA==', path: '/file' } })).status, 400)
    assert.equal((await post('/send', { ...upload, model: 'llama', attachment: { kind: 'text', data: 'dGVzdA==' } })).status, 400)
    assert.equal(catalog.core.tools, true)
    assert.equal(catalog.core.recovery, true)
    const inspect = { action: 'inspect' }
    assert.equal((await post('/jobs', inspect, { 'X-Session': '' })).status, 403)
    const evidence = await (await post('/jobs', inspect)).json()
    assert.deepEqual(evidence.items[0].files, [
      { name: 'hello.txt', state: 'published' },
      { name: 'other.txt', state: 'original' },
    ])
    const checked = { action: 'checked', requestId: interrupted }
    assert.equal((await post('/jobs', checked)).status, 400)
    assert.equal((await post('/jobs', { ...checked, confirm: false })).status, 400)
    assert.equal((await post('/jobs', { ...checked, confirm: true })).status, 200)
    assert.deepEqual(await (await post('/jobs', inspect)).json(), { items: [] })
    assert.deepEqual(catalog.core.editVariants, ['classic-v1', 'precise-v1', 'memory-v1', 'plan-v1'])
    assert.equal(catalog.core.editMemory, true)
    assert.deepEqual(catalog.core.readers, [])
    const disk = catalog.models.find((m) => m.load === settings.models[0].id)
    assert.equal(disk.id, 'gguf:' + settings.models[0].id)
    assert.equal(disk.path, undefined)
    const memory = await (await post('/memory')).json()
    assert.ok(Array.isArray(memory.rows))
    assert.equal(typeof memory.total, 'number')
    assert.equal(typeof memory.busy, 'boolean')
    const root = join(home, 'git', 'demo')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'Cargo.toml'), '[package]')
    const inspection = {
      ...requestData,
      id: '',
      path: [],
      requestId: randomUUID(),
      selection: { mode: 'agent', strategy: 'once', maxRepairs: 1, checkSeconds: 1 },
      question: 'а теперь видишь проект?\n' + root,
    }
    assert.equal((await post('/turn', inspection, { 'X-Session': '' })).status, 403)
    assert.equal((await post('/turn', { ...inspection, prior: { root } })).status, 400)
    const reviewed = await post('/turn', inspection)
    assert.equal(reviewed.status, 200)
    const events = (await reviewed.text())
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row))
    assert.deepEqual(
      events.map((e) => e.type),
      ['delta', 'result'],
    )
    assert.match(events[0].text, /Cargo.toml/)
    assert.equal(events[1].execution.operation, 'inspect')
    const receipt = { requestId: inspection.requestId }
    assert.equal((await post('/receipt', receipt, { 'X-Session': '' })).status, 403)
    const saved = await (await post('/receipt', receipt)).json()
    assert.equal(saved.state, 'saved')
    assert.equal(saved.result.turn, events[1].turn)
    assert.equal((await post('/turn', { ...inspection, question: 'changed' })).status, 409)
    assert.equal((await post('/turn', { ...inspection, path: ['other'] })).status, 409)
    renameSync(root, root + '-removed')
    const again = await post('/turn', inspection)
    assert.equal(again.status, 200)
    assert.deepEqual((await again.text()).trim().split('\n').map(JSON.parse), events)
    assert.equal((await post('/sessions', { path: '/tmp' })).status, 400)
    assert.equal(
      (
        await post('/send', {
          question: 'test',
          model: 'ollama:fixture',
          path: [],
          selection: { mode: 'agent' },
        })
      ).status,
      400,
    )
    const target = { id, branch: 'root' }
    const portable = await (await post('/tree/export', { id })).json()
    assert.equal(portable.format, 'kepos.tree/v1')
    assert.equal(portable.notes, undefined)
    const clone = await (await post('/tree/import', portable)).json()
    assert.ok(clone.id && clone.id !== id)
    const copy = await (await post('/read', clone)).json()
    const name = '~/manual.py'
    const manual = { ...clone, name, action: 'save', source: '# confirmed', version: null, confirm: true }
    const readFile = { ...clone, action: 'read', name }
    assert.equal((await post('/files', manual)).status, 400)
    assert.equal((await post('/files', { ...manual, confirmHome: name }, { 'X-Session': '' })).status, 403)
    assert.equal(existsSync(join(home, 'manual.py')), false)
    const file = (await (await post('/files', { ...manual, confirmHome: name })).json()).file
    assert.equal(file.source, manual.source)
    assert.equal((await post('/files', { ...readFile, ...target })).status, 400)
    assert.deepEqual((await (await post('/files', readFile)).json()).file, file)
    renameSync(join(home, 'manual.py'), join(home, 'moved.py'))
    writeFileSync(join(home, 'manual.py'), file.source)
    assert.equal((await post('/files', readFile)).status, 409)
    assert.equal((await post('/files', { ...manual, version: file.version, confirmHome: name })).status, 409)
    assert.notEqual(copy.turns[0].id, turn)
    assert.equal(copy.turns[0].model, '')
    for (const fields of [{ note: null }, { cut: null }, { turn }, { confirm: false }, { branch: 'other' }])
      assert.equal((await post('/delete', { ...clone, confirm: true, ...fields })).status, 400)
    assert.equal((await post('/read', clone)).status, 200)
    assert.equal((await post('/delete', { ...target, confirm: true })).status, 409)
    assert.deepEqual(await (await post('/delete', { ...clone, confirm: true })).json(), { deleted: true })
    assert.equal((await post('/read', clone)).status, 409)
    assert.equal(
      (
        await post('/send', {
          ...target,
          question: 'test',
          model: 'ollama:fixture',
          path: [],
        })
      ).status,
      409,
    )
    const cli = launch(t, 'kepos-native', ['stdio'], home)
    const terminal = async (route, data = {}) => {
      cli.child.stdin.write(JSON.stringify({ route, data }) + '\n')
      return (await cli.next()).body
    }
    assert.ok((await terminal('/sessions')).chats.some((chat) => chat.id === id))
    assert.equal((await terminal('/turn', { ...inspection, requestId: randomUUID() })).status, 400)
    const before = await terminal('/jobs', { action: 'list' })
    assert.equal(before.jobs[0].state, 'paused')
    assert.ok(!('requestId' in before.jobs[0]))
    assert.equal((await terminal('/jobs', { action: 'cancel', requestId })).status, 400)
    const task = {
      ...requestData,
      requestId: randomUUID(),
      question: 'Из браузера',
    }
    const submit = { action: 'submit', request: task, path: [turn] }
    assert.equal((await post('/jobs', { ...submit, path: [] })).status, 409)
    assert.equal(
      (
        await post('/jobs', {
          ...submit,
          request: { ...task, selection: { mode: 'agent' } },
        })
      ).status,
      400,
    )
    assert.equal((await (await post('/jobs', submit)).json()).job.state, 'paused')
    const queued = {
      id,
      branch: 'root',
      model: 'llama',
      question: 'Из терминала',
      requestId: randomUUID(),
      path: [turn],
      thinking: false,
    }
    const pythonResult = execFileSync('python3', ['-B', '-c', `
import json,sys
from kepos_tui import client
task=json.loads(sys.argv[1])
peer=client.Local()
try:
    root=dict(id=task["id"],branch="root")
    assert client.call(peer,"/read",root)["turns"][0]["answer"]=="答案"
    assert peer.native and peer.child.args[1]=="bridge"
    assert client.call(peer,"/search",{"query":"Тест"})["hits"][0]["id"]==task["id"]
    # The fixture has a paused predecessor, so no inference can start.
    client.call(peer,"/catalog")
    assert client.can_queue(peer)
    assert client.can_live(peer)
    print(json.dumps(client.call(peer,"/queue-chat",task)))
finally:
    peer.close()
`, JSON.stringify(queued)], {
      cwd: join(cwd, 'tools/kepos-terminal'),
      env: { HOME: home, PATH: process.env.PATH, PYTHONUTF8: '1' },
      timeout: 15000,
    })
    assert.deepEqual(JSON.parse(pythonResult), {
      state: 'paused',
      requestId: queued.requestId,
    })
    assert.equal((await (await post('/jobs', { action: 'list' })).json()).jobs.length, 3)
    assert.equal(
      (
        await post('/jobs', {
          action: 'resume',
          requestId: queued.requestId,
          confirm: true,
        })
      ).status,
      409,
    )
    for (const key of [requestId, task.requestId, queued.requestId]) {
      assert.equal(
        (await (await post('/jobs', { action: 'cancel', requestId: key })).json()).job.state,
        'cancelled',
      )
      assert.equal((await post('/jobs', { action: 'remove', requestId: key })).status, 200)
    }
    assert.deepEqual(await terminal('/jobs', { action: 'list' }), { jobs: [] })
    const fork = await (
      await post('/branch', {
        ...target,
        at: turn,
        side: 'answer',
        start: 0,
        quote: '答案',
        question: 'Почему?',
      })
    ).json()
    assert.ok(fork.branch && fork.branch !== 'root')
    const branch = { id, branch: fork.branch }
    assert.equal((await terminal('/read', branch)).turns[0].answer, '答案')
    const note = await terminal('/note', {
      ...branch,
      at: turn,
      side: 'answer',
      start: 0,
      quote: '答案',
      text: 'понятно',
      marker: 'note',
    })
    assert.equal(note.notes.length, 1)
    assert.equal((await (await post('/read', branch)).json()).notes[0].text, 'понятно')
    assert.equal(
      (
        await post('/directions', {
          id,
          value: { areas: ['Электроника'], goals: [] },
        })
      ).status,
      200,
    )
    assert.equal((await post('/graph', { id, withThoughts: true })).status, 200)
    const db = join(dir, 'kepos.sqlite')
    renameSync(db, db + '.old')
    writeFileSync(db, '')
    assert.equal((await post('/sessions')).status, 503)
    assert.equal((await terminal('/sessions')).status, 503)
    host.child.stdin.end()
    assert.equal((await host.closed)[0], 0)
    // stdin is still open. An independent terminal host would never exit here.
    assert.equal((await cli.closed)[0], 0)
  },
)

test('home mode shares history but isolates personal sessions and survives offline Serve', async () => {
  const home = mkdtempSync('/tmp/kp-')
  const owner = await browser(home, async (_, __, ___, emit) => emit('shared reply'), 'home')
  try {
    const local = new URL(owner.url)
    const remote = owner.personal
    assert.notEqual(remote, local.origin)
    const identity = { 'Tailscale-User-Login': 'owner@example.invalid' }
    const post = (origin, path, token, body = {}) => fetch(origin + path, {
      method: 'POST',
      headers: { Origin: origin, 'X-Session': token, 'Content-Type': 'application/json',
        ...(origin === remote ? identity : {}) },
      body: JSON.stringify(body),
    })
    assert.doesNotMatch(await (await fetch(local.origin)).text(), /data-remote=/)
    assert.equal((await fetch(remote)).status, 403)
    assert.match(await (await fetch(remote, { headers: identity })).text(), /data-remote="true"/)
    const { token } = await (await post(remote, '/pair', '', { code: owner.pairing })).json()
    assert.ok(token)
    assert.equal((await post(local.origin, '/sessions', token)).status, 403)
    assert.equal((await post(remote, '/sessions', local.hash.slice(1))).status, 403)
    assert.equal((await post(remote, '/files', token)).status, 403)
    assert.equal((await post(remote, '/studio', token, { action: 'overview' })).status, 403)
    assert.equal((await post(remote, '/send', token, {
      requestId: randomUUID(), model: 'ollama:fixture', path: [], question: 'test', assistant: true,
    })).status, 403)
    assert.equal((await post(local.origin, '/studio', token, { action: 'overview' })).status, 403)
    const gallery = { action: 'card', seed: 42, index: 0 }
    assert.equal((await post(remote, '/art/stream', '', gallery)).status, 403)
    const { card } = await (await post(remote, '/art/stream', token, gallery)).json()
    assert.equal(card.title, 'Сад Эпикура')
    assert.equal((await post(remote, '/art/stream', token, { action: 'record', card })).status, 400)
    assert.equal((await post(remote, '/art/stream', token, { action: 'topics' })).status, 400)
    assert.equal((await post(remote, '/art/stream', token, { action: 'save', card })).status, 200)
    assert.deepEqual((await owner.post('/art/favorites', { action: 'list' }))[0].items[0].card, card)
    const result = await owner.post('/send', {
      question: 'hello', model: 'ollama:fixture', path: [], requestId: randomUUID(),
    })
    const { id } = result.at(-1)
    assert.ok(id)
    const view = await (await post(remote, '/read', token, { id, branch: 'root' })).json()
    assert.equal(view.turns[0].answer, 'shared reply')
    await owner.stop()
    const offline = await browser(home, () => assert.fail('unexpected inference'), 'offline')
    try {
      assert.equal((await offline.post('/sessions', {}))[0].chats[0].id, id)
    } finally { await offline.stop() }
  } finally {
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('gallery previews stay out of cards and dialogue bypasses topic memory', async t => {
  const home = mkdtempSync('/tmp/kp-')
  const calls = []
  const owner = await browser(home, async (_, messages, signal, emit, limit, metrics, schema) => {
    const query = JSON.parse(messages.at(-1).content)
    calls.push({ query, schema, limit })
    if (!schema) metrics.thinking('тест '.repeat(400))
    if (!schema && query.слушатель === 'Лимит') return {finishReason: 'length'}
    emit(JSON.stringify(query.разговор
      ? { reply: query.разговор.length ? 'Проверим на примере дерева.' : 'Как звучит дождь в лесу?' }
      : { title: 'Пробный вопрос', body: 'Рисунок колец дерева зависит от условий его роста.', next: 'Что такое дуб?' }))
  })
  t.after(async () => { await owner.stop(); rmSync(home, { recursive: true, force: true }) })
  owner.resident()
  const stream = async data => (await owner.post('/art/stream', data))[0]
  const generate = extra => stream({ action: 'generate', request: {
    model: '', seed: 1, index: 0, recent: [], topic: 'Лес', ...extra,
  } })
  const fact = await generate({ thinking: true })
  assert.ok(fact.preview.startsWith('тест'))
  assert.ok(fact.truncated)
  assert.ok(Buffer.byteLength(fact.preview) <= 1200)
  assert.equal(fact.card.preview, undefined)
  assert.equal(calls[0].limit, 1024)
  await stream({ action: 'record', card: fact.card })
  const first = await generate({ dialogue: { lines: [] } })
  assert.equal(first.card.title, 'Ада')
  assert.equal(first.preview, undefined)
  assert.deepEqual(calls[1].schema.required, ['reply'])
  assert.doesNotMatch(JSON.stringify(calls[1]), /Пробный вопрос|тест/)
  const second = await generate({index: 1, dialogue: {lines: [first.card.body], cue: 'А что с корнями?'}})
  assert.equal(second.card.title, 'Лев')
  assert.equal(calls[2].query.слушатель, 'А что с корнями?')
  assert.equal(calls[2].query.разговор[0].кто, 'Ада')
  await assert.rejects(generate({dialogue: {lines: [], role: 'custom'}}), /400/)
  await assert.rejects(generate({dialogue: {lines: [], cue: 'ю'.repeat(241)}}), /400/)
  assert.equal(calls.length, 3)
  const retry = await generate({thinking:true,index:1,dialogue:{lines:[first.card.body],cue:'Лимит'}})
  assert.equal(retry.fallback,true)
  assert.equal(retry.card.title,'Лев')
  assert.equal(calls.length,5)
  assert.deepEqual(calls[3].query,calls[4].query)
  assert.equal(calls[4].limit,512)
  assert.deepEqual(calls[4].schema.required,['reply'])
  const examples = join(cwd, 'tools/kepos-core/scenes')
  for (const file of readdirSync(examples).filter(file => file.endsWith('.json'))) {
    const scene = JSON.parse(readFileSync(join(examples, file), 'utf8'))
    const dialogue = {lines: [], scene}
    const first = await generate({dialogue})
    assert.equal(first.card.title, scene.participants[0].name)
    assert.equal(calls.at(-1).query.обстановка, scene.setting)
    assert.equal(calls.at(-1).query.цель, scene.participants[0].goal)
    assert.ok(!JSON.stringify(calls.at(-1)).includes(scene.participants[1].goal))
    const second = await generate({index: 1, dialogue: {...dialogue, lines: [first.card.body]}})
    assert.equal(second.card.title, scene.participants[1].name)
    assert.equal(calls.at(-1).query.говоришь, second.card.title)
    assert.equal(calls.at(-1).query.разговор[0].кто, first.card.title)
    const count = calls.length
    await assert.rejects(generate({dialogue: {...dialogue, scene: {...scene, tools: true}}}), /400/)
    assert.equal(calls.length, count)
  }
})

test('gallery dialogue progress streams only opted-in preview and one validated card', { timeout: 90000 }, async t => {
  const home = mkdtempSync('/tmp/kp-')
  const release = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  const owner = await browser(home, async (_, messages, signal, emit, limit, metrics, schema) => {
    if (messages.at(-1).content === 'Частный вопрос') return emit('Частный ответ.')
    const cue = JSON.parse(messages.at(-1).content).слушатель
    // Even an unexpected provider preview must stay hidden without opt-in.
    metrics.thinking('Начало ')
    if (cue === 'Отмена' || cue === 'Приоритет') {
      await once(signal, 'abort')
      if (cue === 'Отмена') cancelled.resolve()
      return
    }
    if (cue === 'Пауза') {
      await release.promise
      metrics.thinking('字'.repeat(500))
      metrics.thinking('за пределами лимита')
    }
    if (cue === 'Лимит' && !schema) return { finishReason: 'length' }
    emit(cue === 'Ошибка' ? 'некорректный ответ' : '{"reply":"Успеем ли мы до рассвета?"}')
  })
  t.after(async () => {
    release.resolve()
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  })
  owner.resident()
  const scene = JSON.parse(readFileSync(join(cwd, 'tools/kepos-core/scenes/courtyard.json')))
  const request = {
    seed: 3, index: 2, model: '', recent: [], topic: 'Двор',
    dialogue: { lines: ['Пора решить.', 'Кто начнёт?'], scene },
  }
  const generate = (cue, thinking = true) => ({
    action: 'generate', progress: true,
    request: { ...request, thinking, dialogue: { ...request.dialogue, cue } },
  })
  const post = data => owner.post('/art/stream', data)
  await assert.rejects(post({action: 'generate', progress: true, request: {...request, dialogue: undefined}}), /400/)
  await assert.rejects(post({action: 'generate', progress: true, request: {...request, index: 3}}), /400/)
  await assert.rejects(post({action: 'generate', progress: true, request: {...request, model:'ollama:local'}}), /412/)
  const started = { stage: 'generating', speaker: 2 }
  const { origin, hash } = new URL(owner.url)
  async function open(cue, signal = AbortSignal.timeout(10000)) {
    const response = await fetch(origin + '/art/stream', {
      method: 'POST', signal, body: JSON.stringify(generate(cue)),
      headers: { Origin: origin, 'X-Session': hash.slice(1), 'Content-Type': 'application/json' },
    })
    assert.match(response.headers.get('content-type'), /application\/x-ndjson/)
    const lines = createInterface({input: Readable.fromWeb(response.body)})[Symbol.asyncIterator]()
    return async () => {
      const { value, done } = await lines.next()
      return done ? null : JSON.parse(value)
    }
  }
  const read = await open('Пауза')
  assert.deepEqual(await read(), started)
  assert.deepEqual(await read(), { thinking: 'Начало ', truncated: false })
  // The fake model cannot complete until the browser has received both events.
  release.resolve()
  const chunk = await read()
  assert.equal(chunk.truncated, true)
  assert.ok(Buffer.byteLength('Начало ' + chunk.thinking) <= 1200)
  const final = await read()
  assert.equal(final.preview, 'Начало ' + chunk.thinking)
  assert.equal(final.truncated, true)
  assert.equal(final.fallback, false)
  assert.equal(final.card.title, scene.participants[2].name)
  assert.equal(final.card.body, 'Успеем ли мы до рассвета?')
  assert.equal(await read(), null)
  const plain = { card: final.card }
  assert.deepEqual(await post(generate('Тихо', false)), [started, plain])
  assert.deepEqual(await post({...generate('Тихо', false), progress: false}), [plain])
  assert.deepEqual(await post(generate('Лимит')), [
    started, {thinking:'Начало ', truncated:false}, {stage:'fallback'},
    {...plain, preview:'Начало', truncated:false, fallback:true},
  ])
  const failed = await post(generate('Ошибка', false))
  assert.deepEqual(failed, [started, {status:502, error:failed[1].error}])
  assert.equal(typeof failed[1].error, 'string')
  assert.doesNotMatch(failed[1].error, /некорректный ответ/)
  const interrupted = await open('Приоритет')
  assert.deepEqual(await interrupted(), started)
  assert.deepEqual(await interrupted(), {thinking:'Начало ', truncated:false})
  const urgent = await owner.post('/temporary', {turns:[], model:'ollama:fixture', question:'Частный вопрос'})
  assert.equal(urgent.at(-1).id, 'temporary')
  const stopped = await interrupted()
  assert.equal(stopped.status, 409)
  assert.equal(typeof stopped.error, 'string')
  assert.doesNotMatch(JSON.stringify(stopped), /Частный/)
  assert.equal(await interrupted(), null)
  const cancel = new AbortController()
  const pending = await open('Отмена', AbortSignal.any([cancel.signal, AbortSignal.timeout(10000)]))
  assert.deepEqual(await pending(), started)
  assert.deepEqual(await pending(), {thinking:'Начало ', truncated:false})
  const end = pending()
  cancel.abort()
  await assert.rejects(end, {name:'AbortError'})
  await cancelled.promise
})

test('dialogue archive paginates by activity and by immutable turn number', async t => {
  const home = mkdtempSync('/tmp/kp-')
  let number = 0
  const owner = await browser(home, async (_, messages, signal, emit) => {
    emit(JSON.stringify({ reply: 'Посмотрим на задачу ' + ++number + '.' }))
  })
  t.after(async () => { await owner.stop(); rmSync(home, { recursive: true, force: true }) })
  owner.resident()
  const scene = JSON.parse(readFileSync(join(cwd, 'tools/kepos-core/scenes/train.json')))
  const archive = async data => (await owner.post('/art/dialogues', data))[0]
  const append = async (archiveId, lines = []) => (await owner.post('/art/stream', {
    action: 'generate', request: {
      seed: 3, topic: 'Путь', model: '', index: lines.length, recent: [],
      dialogue: { archiveId, scene, lines: lines.slice(-4) },
    },
  }))[0].card.body
  const id = randomUUID()
  const lines = [await append(id)]
  for (let i = 0; i < 40; i++) await append(randomUUID())
  const newest = await archive({action:'list'})
  assert.equal(newest.items.length, 40)
  assert.equal(newest.more, true)
  const last = await archive({action:'list', before:newest.items.at(-1).seq})
  assert.deepEqual(last.items.map(row => row.id), [id])
  assert.equal(last.more, false)
  while (lines.length < 129) lines.push(await append(id, lines))
  assert.equal((await archive({action:'list'})).items[0].id, id)
  const head = await archive({action:'read', id})
  assert.equal(head.turns.length, 128)
  assert.equal(head.count, 129)
  assert.equal(head.more, true)
  lines.push(await append(id, lines))
  const earlier = await archive({action:'read',id,before:head.turns[0].number})
  assert.equal(earlier.more, false)
  assert.deepEqual(earlier.turns.map(t => t.number), [1])
  assert.deepEqual([...earlier.turns, ...head.turns].map(t => t.card.body), lines.slice(0, -1))
})

test('dialogue archive resumes one exact scene and forgets removed text even during inference', {timeout: 90000}, async t => {
  const home = mkdtempSync('/tmp/kp-')
  const calls = []
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  async function generate(_, messages, signal, emit, limit, metrics, schema) {
    const user = JSON.parse(messages.at(-1).content)
    calls.push(user)
    if (!schema) {
      metrics.thinking('черновой фрагмент модели')
      return { finishReason: 'length' }
    }
    if (user.слушатель === 'Задержка') {
      waiting.resolve()
      await release.promise
    }
    emit(user.слушатель === 'Ошибка' ? 'некорректный JSON' : JSON.stringify({ reply: 'Сверим чертёж ' + calls.length + '.' }))
  }
  let owner = await browser(home, generate)
  t.after(async () => {
    release.resolve()
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  })
  owner.resident()
  const id = randomUUID()
  const scene = JSON.parse(readFileSync(join(cwd, 'tools/kepos-core/scenes/courtyard.json')))
  const dialogue = { lines: [], scene, archiveId: id }
  const request = { seed: 56, index: 0, model: '', recent: [], topic: 'Мастерская', dialogue }
  const play = (extra, progress = false) => owner.post('/art/stream', {
    action: 'generate', progress, request: { ...request, ...extra },
  })
  const archive = async data => (await owner.post('/art/dialogues', data))[0]
  const read = before => archive({ action: 'read', id, before })
  const list = query => archive({ action: 'list', query })
  const { origin } = new URL(owner.url)
  const blocked = await fetch(origin + '/art/dialogues', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  })
  assert.equal(blocked.status, 403)
  await blocked.body.cancel()
  await assert.rejects(archive({ action: 'list', before: -1 }), /400/)
  await assert.rejects(read(0), /400/)
  await assert.rejects(play({ dialogue: { ...dialogue, archiveId: 'bad' } }), /400/)
  await assert.rejects(play({ dialogue: { ...dialogue, scene: undefined } }), /400/)
  await assert.rejects(play({ dialogue: { ...dialogue, history: ['inject'] } }), /400/)
  await assert.rejects(read(), /410/)
  assert.equal(calls.length, 0)
  await play({ dialogue: { ...dialogue, archiveId: undefined } })
  await assert.rejects(play({ dialogue: { ...dialogue, cue: 'Ошибка' } }), /502/)
  assert.deepEqual(await list(), { items: [], more: false })
  const cue = 'Сэкономим краску?'
  const first = (await play({ thinking: true, attempt: 2, dialogue: { ...dialogue, cue } }, true)).at(-1)
  assert.equal(first.fallback, true)
  const head = await read()
  assert.deepEqual(head.scene, scene)
  assert.equal(head.seed, 56)
  assert.equal(head.created, head.updated)
  const { elapsedMs } = head.turns[0]
  assert.ok(Number.isInteger(elapsedMs) && elapsedMs >= 0)
  assert.deepEqual(head.turns, [{
    number: 1, card: first.card, cue, at: head.created, elapsedMs, model: 'ollama:fixture',
    thinking: true, fallback: true, attempt: 2, policy: 'scene-v4', delivery: {style:'expressive',length:'long'}, context: { recent: [], recalled: [] },
  }])
  const lines = [first.card.body]
  const count = calls.length
  await assert.rejects(play({}), /410/)
  for (const extra of [
    { topic: 'Лес' }, { seed: 99 }, { dialogue: { ...dialogue, lines: ['Подмена.'] } },
    { dialogue: { ...dialogue, lines, scene: { ...scene, setting: 'Парк' } } },
  ]) await assert.rejects(play({ index: 1, dialogue: { ...dialogue, lines }, ...extra }), /410/)
  assert.equal(calls.length, count)
  await owner.stop()
  owner = await browser(home, generate)
  owner.resident()
  assert.deepEqual(await read(), head)
  for (let index = 1; index <= 5; index++) {
    const [next] = await play({ index, dialogue: { ...dialogue, lines: lines.slice(-4) } })
    lines.push(next.card.body)
    assert.equal(next.card.title, scene.participants[index % 3].name)
  }
  assert.equal(calls.at(-1).раньше[0].слушатель, cue)
  assert.doesNotMatch(JSON.stringify(calls), /черновой фрагмент модели/)
  assert.deepEqual((await read(4)).turns.map(t => t.number), [1, 2, 3])
  assert.equal((await read()).count, 6)
  assert.deepEqual((await read()).turns[5].context, { recent: [2,3,4,5], recalled:[1] })
  const [summary] = (await list()).items
  assert.equal(summary.count, 6)
  assert.deepEqual(summary.names, scene.participants.map(p => p.name))
  assert.equal(summary.model, 'ollama:fixture')
  assert.ok(summary.updated >= head.updated)
  for (const query of ['МАСТЕРСКАЯ','тимур','КРАСКУ','чертёж'])
    assert.deepEqual((await list(query)).items, [summary])
  assert.deepEqual((await list('черновой фрагмент')).items, [])
  assert.deepEqual((await archive({ action: 'list', before: summary.seq })).items, [])
  await assert.rejects(archive({ action: 'remove', id, confirm: false }), /400/)
  const db = new DatabaseSync(join(home, 'Library/Application Support/QwenRunner/conversations/kepos.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const stored = JSON.stringify(db.prepare('SELECT * FROM art_dialogue_turns').all())
  assert.doesNotMatch(stored, /черновой фрагмент|некорректный JSON|system|prompt|preview/)
  const pending = play({ index: 6, dialogue: { ...dialogue, lines: lines.slice(-4), cue: 'Задержка' } }, true)
  await waiting.promise
  assert.deepEqual(await archive({ action: 'remove', id, confirm: true }), { removed: true })
  release.resolve()
  assert.equal((await pending).at(-1).status, 410)
  await assert.rejects(read(), /410/)
  await assert.rejects(play({}), /410/)
  assert.equal(db.prepare('SELECT count(*) n FROM art_dialogue_turns').get().n, 0)
  assert.deepEqual(await list(), { items: [], more: false })
  assert.deepEqual((await owner.post('/sessions', {}))[0].chats, [])
})

test('gallery runs locally without saving turns or switching the resident model', async t => {
  const home = mkdtempSync('/tmp/kp-')
  const calls = []
  const owner = await browser(home, async (id, messages, _, emit, limit, __, schema) => {
    calls.push({ id, messages, limit, schema })
    emit(JSON.stringify({ title: 'Годичные кольца', body: 'Рисунок колец дерева зависит от условий его роста.', next: 'Как устроена крона дерева?' }))
  })
  t.after(async () => {
    await owner.stop()
    rmSync(home, { recursive: true, force: true })
  })
  owner.resident()
  const term = launch(t, 'kepos-native', ['stdio'], home)
  const ask = async extra => {
    const data = { seed: 3, index: 2, model: '', recent: ['Прошлая карточка'], ...extra }
    term.child.stdin.write(JSON.stringify({ route: '/art', data }) + '\n')
    return (await term.next()).body
  }
  assert.equal((await ask({ model: 'ollama:local' })).status, 412)
  const scene = JSON.parse(readFileSync(join(cwd, 'tools/kepos-core/scenes/train.json')))
  assert.equal((await ask({ index: 0, recent: [], topic: 'Поезд', dialogue: {
    lines: [], scene, archiveId: randomUUID(),
  } })).status, 400)
  assert.equal((await ask({ prompt: 'custom' })).status, 400)
  const result = await ask({})
  assert.equal(result.card.title, 'Годичные кольца')
  assert.equal(result.card.topic, 'Открытие')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'ollama:fixture')
  assert.equal(calls[0].limit, 512)
  assert.deepEqual(calls[0].schema.required, ['title', 'body', 'next'])
  assert.deepEqual(calls[0].messages.map(m => m.role), ['system','user'])
  assert.match(calls[0].messages[1].content, /Прошлая карточка/)
  const topic = 'Деревья'
  const focused = await ask({ topic })
  assert.equal(focused.card.topic, topic)
  assert.doesNotMatch(calls.at(-1).messages[1].content, /Прошлая карточка/)
  const history = async data => {
    term.child.stdin.write(JSON.stringify({ route: '/art/history', data }) + '\n')
    return (await term.next()).body
  }
  assert.deepEqual((await history({ action: 'topics' })).topics, [])
  assert.equal((await history({ action: 'show', card: focused.card })).added, true)
  const read = await history({ action: 'read', topic, index: 0 })
  assert.deepEqual(read.card, focused.card)
  assert.equal(read.count, 1)
  assert.equal(calls.length, 2)
  assert.equal((await ask({ topic })).status, 502)
  const prompt = JSON.parse(calls.at(-1).messages[1].content)
  assert.equal(prompt.тема, topic)
  assert.deepEqual(prompt.исключить, [focused.card.title])
  assert.deepEqual(prompt['недавние факты'], [focused.card.body])
  assert.notEqual(prompt.ракурс, JSON.parse(calls[1].messages[1].content).ракурс)
  const stream = async data => (await owner.post('/art/stream', data))[0]
  const request = { seed: 1, index: 0, model: '', recent: [], topic: 'Лес' }
  await assert.rejects(stream({ action: 'generate', request: { ...request, prompt: 'custom' } }), /400/)
  assert.equal((await ask({ index: 3, trail: result.trail })).status, 502)
  const continued = JSON.parse(calls.at(-1).messages[1].content)
  assert.equal(continued['вопрос читателя'], 'Как устроена крона дерева?')
  assert.equal(continued.ракурс, undefined)
  assert.equal(continued.seen, undefined)
  const { card, trail } = await stream({ action: 'generate', request })
  await assert.rejects(stream({ action: 'generate', request: { ...request, trail } }), /502/)
  assert.equal(JSON.parse(calls.at(-1).messages[1].content)['вопрос читателя'], trail.question)
  assert.equal(card.topic, 'Лес')
  const { origin, hash } = new URL(owner.url)
  const rejected = await fetch(origin + '/art/stream', {
    method: 'POST', headers: { Origin: origin, 'X-Session': hash.slice(1), 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'generate', request: { seed: 1, index: 0, model: '', recent: [card.title] } }),
  })
  assert.equal(rejected.status, 502)
  assert.deepEqual(await rejected.json(), { cardIssue: 'duplicate' })
  assert.equal((await history({ action: 'read', topic: 'Лес', index: 0 })).card, undefined)
  assert.equal((await stream({ action: 'record', card })).added, true)
  assert.deepEqual((await history({ action: 'read', topic: 'Лес', index: 0 })).card, card)
  assert.equal((await stream({ action: 'save', card })).duplicate, false)
  assert.equal((await stream({ action: 'save', card })).duplicate, true)
  assert.deepEqual((await owner.post('/sessions', {}))[0].chats, [])
  assert.deepEqual(owner.releases, [])
  term.child.stdin.end()
  await term.closed
})

test('character catalogue survives restart and dialogue replays the simulated intent privately', async t => {
  const home = mkdtempSync('/tmp/kp-')
  const calls = []
  async function generate(_, messages, signal, emit) {
    calls.push(JSON.parse(messages.at(-1).content))
    emit(JSON.stringify({reply: 'Проверим вариант ' + calls.length + '.'}))
  }
  let owner = await browser(home, generate)
  t.after(async () => { await owner.stop(); rmSync(home, {recursive:true, force:true}) })
  const api = async data => (await owner.post('/art/dialogues', data))[0]
  const character = {name:'Ася', role:'Ботаник', goal:'Найти семена', style:'concise',
    behavior:{empathy:85, resolve:35, curiosity:40, drive:'bond'}}
  const save = data => api({action:'saveCharacter',character,...data})
  await assert.rejects(save({character:{...character,behavior:{...character.behavior,empathy:101}}}),/400/)
  const {savedCharacter: saved} = await save()
  await owner.stop()
  owner = await browser(home, generate)
  assert.deepEqual((await api({action:'characters'})).characters,[saved])
  const {savedCharacter: next} = await save({...saved,character:{...character,name:'Лина'}})
  await assert.rejects(save(saved),/410/)
  const scene = {participants:[character,{...character,name:'Том',goal:'Тайная цель',behavior:{...character.behavior,drive:'lead',resolve:95}}]}
  const {simulation} = await api({action:'simulate',scene})
  assert.equal(simulation.length,12)
  assert.equal(calls.length,0)
  assert.equal(simulation[0].action,'help')
  const id = randomUUID()
  owner.resident()
  const lines = []
  for (let index = 0; index < 3; index++) {
    const [result] = await owner.post('/art/stream', {action:'generate', request:{
      seed:5,index,model:'',recent:[],topic:'Лес',dialogue:{lines,scene,archiveId:id},
    }})
    lines.push(result.card.body)
    assert.deepEqual(result.interaction,simulation[index])
  }
  assert.equal(calls[0].кому,'Том')
  assert.deepEqual(calls[0].характер,character.behavior)
  assert.ok(!JSON.stringify(calls[0]).includes('Тайная цель'))
  await assert.rejects(api({action:'deleteCharacter',id:saved.id,revision:saved.revision,confirm:true}),/410/)
  await api({action:'deleteCharacter',id:next.id,revision:next.revision,confirm:true})
  assert.deepEqual((await api({action:'characters'})).characters,[])
  const archived = await api({action:'read',id})
  assert.deepEqual(archived.scene,scene)
  assert.deepEqual(archived.turns.map(t=>t.context.interaction),simulation.slice(0,3))
})

test('studio records each visit of a single-file repair and receipt replay runs no model', async t => {
  const home = mkdtempSync('/tmp/kp-')
  const checkOutput = process.platform === 'darwin'
  const replies = [
    { tool: 'create' },
    { source: checkOutput ? 'print(41)' : 'print(' },
    { source: 'print(42)' },
  ]
  let calls = 0
  const owner = await browser(home, async (_, messages, signal, emit) => {
    emit(JSON.stringify(replies[calls++]))
  })
  t.after(async () => { await owner.stop(); rmSync(home, { recursive:true, force:true }) })
  owner.resident()
  const request = {
    question: checkOutput ? 'Создай и запусти файл test.py на Python\nОжидаемый вывод: 42' :
      'Создай файл example.py на Python без запуска',
    model:'ollama:fixture', id:'', path:[], branch:'root', requestId:randomUUID(),
    protocol:1, thinking:false,
    selection:{ mode:'agent', strategy:'repair', maxRepairs:1, checkSeconds:2 },
  }
  const result = (await owner.post('/turn', request)).at(-1)
  assert.equal(result.execution.outcome, 'completed')
  const overview = async () => (await owner.post('/studio', { action:'overview' }))[0]
  const [run] = (await overview()).runs
  assert.equal(run.kind, 'file')
  assert.equal(run.status, 'completed')
  assert.equal(run.turn, result.turn)
  assert.equal(run.chat, result.id)
  const trace = async () => (await owner.post('/studio', { action:'trace', runId:run.id }))[0]
  const {events} = await trace()
  const done = events.filter(event => event.type === 'finished')
  assert.deepEqual(done.map(e => e.nodeId), checkOutput
    ? ['bind','draft','verify','compare','draft','verify','compare','receipt']
    : ['bind','draft','draft','receipt'])
  assert.deepEqual(done.filter(e => e.nodeId === 'draft').map(e => e.visit), [1,2])
  assert.equal(done.find(e => e.outcome === 'repair').next, 'draft')
  assert.doesNotMatch(JSON.stringify(events), /print|test[.]py|example[.]py/)
  assert.equal((await owner.post('/turn', request)).at(-1).turn, result.turn)
  assert.equal((await overview()).runs.length, 1)
  assert.deepEqual((await trace()).events, events)
  assert.equal(calls, 3)
})

test('model NPC commits its actual decision with the dialogue and restores it across restart', async t => {
  const home = mkdtempSync('/tmp/kp-')
  const calls = []
  async function generate(_, messages, signal, emit, limit, metrics, schema) {
    calls.push({query: JSON.parse(messages.at(-1).content), schema})
    emit(JSON.stringify(calls.length === 1 ? {target:0, action:'help', reply:'Себе.'}
      : calls.length === 2 ? {target:2, action:'press', reply:'Передай сигнал сейчас!'}
      : {target:0, action:'resist', reply:'Нужно сберечь батарею.'}))
  }
  let owner = await browser(home, generate)
  t.after(async () => { await owner.stop(); rmSync(home, {recursive:true, force:true}) })
  const scene = JSON.parse(readFileSync(join(cwd, 'tools/kepos-core/npc/examples/scene.json'), 'utf8'))
  scene.controller = 'model'
  const id = randomUUID()
  const lines = []
  const turn = async dialogue => (await owner.post('/art/stream', {action:'generate', request:{
    seed:5,index:lines.length,model:'',recent:[],topic:'Связь',dialogue:{lines,scene,archiveId:id,...dialogue},
  }}))[0]
  owner.resident()
  await assert.rejects(turn({archiveId:undefined}), /400/)
  assert.equal(calls.length,0)
  await assert.rejects(turn({}), /502/)
  const first = await turn({cue:'Снег усиливается.'})
  assert.equal(first.interaction.target,2)
  assert.equal(first.interaction.action,'press')
  assert.deepEqual(calls[1].schema.properties.target.enum,[1,2])
  assert.ok(!JSON.stringify(calls[1].query).includes(scene.participants[1].goal))
  assert.deepEqual(calls[1].query.recent,[])
  lines.push(first.card.body)
  await owner.stop()
  owner = await browser(home, generate)
  owner.resident()
  const second = await turn({})
  assert.equal(second.interaction.actor,1)
  assert.equal(calls[2].query.recent[0].stimulus,'Снег усиливается.')
  assert.deepEqual(calls[2].query.recent[0].interaction,first.interaction)
  const [record] = await owner.post('/art/dialogues',{action:'read',id})
  assert.deepEqual(record.turns.map(t=>t.policy),['npc-v1','npc-v1'])
  assert.deepEqual(record.turns.map(t=>t.context.interaction),[first.interaction,second.interaction])
  const [overview] = await owner.post('/studio', {action:'overview'})
  assert.deepEqual(overview.runs.map(r=>r.kind),['npc','npc','npc'])
  const trace = async run => (await owner.post('/studio',{action:'trace',runId:run.id}))[0]
  const failed = overview.runs.find(r=>r.status==='failed')
  const invalid = (await trace(failed)).events.at(-1)
  assert.equal(invalid.nodeId,'validate')
  assert.equal(invalid.type,'failed')
  for (const run of overview.runs.filter(r=>r.status==='completed')) {
    const {events} = await trace(run)
    assert.deepEqual(events.filter(e=>e.type==='finished').map(e=>e.nodeId),['prepare','decide','validate','commit'])
    assert.doesNotMatch(JSON.stringify(events),/Снег|Передай сигнал|Мира|Лин/)
  }
  assert.equal(calls.length,3)
})
