import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { listenForReopen, reopen } from './reopen.mjs'
import { launchAddress } from './links.mjs'

test('second launch delegates to the owner, including bookmarks from an old port', async (t) => {
  const dir = mkdtempSync('/tmp/kepos-launch-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const urls = []
  assert.equal(await reopen(dir), false)
  const server = await listenForReopen(dir, (link) =>
    urls.push(launchAddress('http://127.0.0.1:8788/#private', link)),
  )
  const id = randomUUID()
  try {
    assert.equal(await reopen(dir), true)
    assert.equal(await reopen(dir, 'http://127.0.0.1:8792/?chat=' + id), true)
    assert.throws(() => reopen(dir, 'http://example.com/#secret'))
    assert.deepEqual(urls, [
      'http://127.0.0.1:8788/#private',
      'http://127.0.0.1:8788/?chat=' + id + '&branch=root#private',
    ])
  } finally {
    server.close()
    await once(server, 'close')
  }
  assert.equal(await reopen(dir), false)
  const path = join(dir, 'launcher', 'owner.sock')
  writeFileSync(path, 'keep')
  await assert.rejects(listenForReopen(dir, () => {}))
  assert.equal(readFileSync(path, 'utf8'), 'keep')
})

test('a second launcher never opens a bookmark in a different execution mode', async (t) => {
  const dir = mkdtempSync('/tmp/kepos-mode-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const link = 'http://127.0.0.1:8788/?chat=' + randomUUID()
  assert.equal(await reopen(dir, link, true), false)
  for (const rust of [false, true]) {
    const opened = []
    const server = await listenForReopen(dir, (value) => opened.push(value), rust)
    try {
      await assert.rejects(reopen(dir, link, !rust), /другом режиме.*Ctrl\+C/)
      assert.deepEqual(opened, [])
      assert.equal(await reopen(dir, link, rust), true)
      assert.deepEqual(opened, [link])
    } finally {
      server.close()
      await once(server, 'close')
    }
  }
})

test('older owners still accept ordinary launches but never open Rust requests', async (t) => {
  const dir = mkdtempSync('/tmp/kepos-legacy-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'launcher'), { mode: 0o700 })
  const opened = []
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let request = ''
    socket.on('data', (chunk) => (request += chunk))
    socket.on('end', () => {
      if (!request.startsWith('open ')) return socket.destroy()
      opened.push(request.slice(5))
      socket.end('1')
    })
  })
  server.listen(join(dir, 'launcher', 'owner.sock'))
  await once(server, 'listening')
  try {
    await assert.rejects(reopen(dir, '', true), /Rust.*Ctrl\+C/)
    assert.deepEqual(opened, [])
    assert.equal(await reopen(dir), true)
    assert.deepEqual(opened, [''])
  } finally {
    server.close()
    await once(server, 'close')
  }
})

function launch(home, view, options = []) {
  const launcher = fileURLToPath(new URL('../talk.mjs', import.meta.url))
  const flags = process.execArgv.filter((arg) => arg === '--experimental-sqlite')
  return spawnSync(process.execPath, [...flags, ...options, launcher, ...view, '--rust'], {
    encoding: 'utf8',
    env: { HOME: home },
    timeout: 5000,
  })
}

test('the Rust launcher rejects guest, math and ambiguous remote views before startup', (t) => {
  const home = mkdtempSync('/tmp/kepos-local-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const view of [
    ['--remote', '--quick'],
    ['--public', '--quick'],
    ['--remote', '--public'],
    ['--guest'],
    ['--math'],
    ['--guest', '--remote'],
  ]) {
    const result = launch(home, view)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /--rust .*один личный удалённый режим/)
    assert.deepEqual(readdirSync(home), [])
  }
})

test('a failed Rust preflight stops before opening storage and suggests rebuilding the core', (t) => {
  const home = mkdtempSync('/tmp/kepos-preflight-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // Deny child processes even if the developer already has a working Rust binary.
  const permission = process.allowedNodeEnvironmentFlags.has('--permission')
    ? '--permission'
    : '--experimental-permission'
  for (const view of [[], ['--remote'], ['--public'], ['--quick']]) {
    const result = launch(home, view, [permission, '--allow-fs-read=*'])
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /make kepos-core/)
    assert.deepEqual(readdirSync(home), [])
  }
})
