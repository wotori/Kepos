import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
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
