// No inference or personal history. Both clients use a single temporary owner.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { history } from '../../qwen-runner/history.mjs'
import { conversationServer } from '../../qwen-runner/talk.mjs'
import { boot } from './fixtures/boot.mjs'

const cwd = fileURLToPath(new URL('../../../', import.meta.url))
const bin = join(cwd, 'tools/kepos-core/target/release')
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

test('one profile lease across both servers, terminal-first startup and crashes', { timeout: 20000 }, async (t) => {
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
  const hybrid = await boot(profile, 'hybrid', calls)
  t.after(() => hybrid.stop())
  assert.equal((await sessions(idle)).status, 423)
  const rejected = launch(t, 'kepos-web-host', ['--pipe'], home)
  assert.equal((await rejected.closed)[0], 1)
  const { id } = await hybrid.submit('', 'root', 'once')
  await hybrid.stop(true)
  const native = launch(t, 'kepos-web-host', ['--pipe'], home)
  await native.next()
  assert.throws(() => conversationServer(dir), /Профиль занят/)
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
  const library = history(dir)
  const updatedAt = Date.now()
  for (const [order, mode] of ['agent', 'chat'].entries()) {
    const requestId = randomUUID()
    library.tasks.save({
      requestId, id: '', branch: 'root', seq: 0, order, createdAt: updatedAt, updatedAt,
      request: { requestId, id: '', branch: 'root', model: 'llama', question: mode,
        selection: { mode }, file: 'private' },
      path: [], log: [{ message: 'private' }], state: order ? 'queued' : 'completed',
    })
  }
  library.close()
  const cli = launch(t, 'kepos-native', ['bridge'], home)
  assert.equal((await cli.next()).owner, 0)
  cli.child.stdin.write('{"route":"/jobs","data":{"action":"list"}}\n')
  assert.deepEqual((await cli.next()).body.jobs, [
    { question: 'chat', model: 'llama', mode: 'chat', state: 'queued', updatedAt },
    { question: 'agent', model: 'llama', mode: 'agent', state: 'unknown', updatedAt },
  ])
})

test('a linked lease cannot bootstrap either server', async (t) => {
  const home = mkdtempSync('/tmp/kp-')
  const dir = join(home, 'Library/Application Support/QwenRunner/conversations')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const target = join(home, 'empty')
  writeFileSync(target, '', { mode: 0o600 })
  symlinkSync(target, join(dir, '.owner.lock'))
  assert.throws(() => conversationServer(dir))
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
    const library = history(dir)
    const { id, turn } = library.begin({ question: 'Тест', model: 'fixture' }).finish('答案')
    const requestId = randomUUID()
    const requestData = {
      requestId,
      id,
      branch: 'root',
      question: 'До перезапуска',
      model: 'llama',
      protocol: 1,
      selection: { mode: 'chat' },
      thinking: false,
    }
    library.tasks.save({
      requestId,
      id,
      branch: 'root',
      request: requestData,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      order: 1,
      path: [turn],
      state: 'queued',
      seq: 0,
      log: [],
    })
    const interrupted = randomUUID()
    library.tasks.prepare(interrupted, { id, branch: 'root' }, [
      { name: 'hello.txt', before: null, after: 'private' },
      { name: 'other.txt', before: null, after: 'missing' },
    ])
    mkdirSync(join(dir, 'files', id, 'root'), { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'files', id, 'root', 'hello.txt'), 'private')
    library.close()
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
