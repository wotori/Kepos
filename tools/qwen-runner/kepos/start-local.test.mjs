import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos launch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const runner = join(dir, 'tools/qwen-runner')
  const target = join(dir, 'tools/kepos-core/target/release')
  for (const path of [runner, target]) mkdirSync(path, { recursive: true })
  const script = join(runner, 'start-local.sh')
  copyFileSync(new URL('../start-local.sh', import.meta.url), script)
  const executable = (path, body) => writeFileSync(path, '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
  executable(join(target, 'kepos-core'), 'exit 99')
  executable(join(runner, 'Start.command'), 'echo "web $*"; exit "${STATUS:-0}"')
  executable(join(dir, 'python3'), 'echo "terminal $*"; exit "${STATUS:-0}"')
  executable(join(dir, 'cargo'), 'echo "cargo $*"; exit "${BUILD:-0}"')
  function run(client, extra = {}, status = 0) {
    const result = spawnSync('/bin/bash', [script, client], {
      env: { PATH: dir + ':/usr/bin:/bin', ...extra },
      encoding: 'utf8',
    })
    assert.equal(result.status, status, result.stderr)
    return result.stdout.trim().split('\n').filter(Boolean)
  }
  return { run, install: () => executable(join(target, 'kepos-writer'), 'exit 99') }
}

test('the web and terminal defaults select an installed core, never an art-only build', (t) => {
  const { run, install } = fixture(t)
  const web = 'web --talk',
    terminal = 'terminal -B tools/kepos-terminal'
  assert.deepEqual(run('web'), [web])
  assert.deepEqual(run('terminal'), [terminal])
  install()
  const check = 'cargo build --frozen --release --features sqlite,local-http --target-dir target'
  assert.deepEqual(run('web'), [check, web + ' --rust'])
  assert.deepEqual(run('terminal'), [check, terminal + ' --rust'])
  assert.deepEqual(run('terminal', { KEPOS_SERVER: 'https://test.invalid' }), [terminal])
  assert.deepEqual(run('web', { KEPOS_LITE: '1' }), [web])
})

test('failed offline build or owner exit never falls through to a second runtime', (t) => {
  const { run, install } = fixture(t)
  install()
  for (const kind of ['web', 'terminal']) {
    const failed = run(kind, { BUILD: '1' }, 1)
    assert.equal(failed.length, 1)
    assert.match(failed[0], /^cargo /)
    const launched = run(kind, { STATUS: '23' }, 23)
    assert.equal(launched.length, 2)
    assert.match(launched[1], / --rust$/)
  }
})
