import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  symlinkSync('/usr/bin/dirname', join(dir, 'dirname'))
  executable(join(dir, 'uname'), 'echo Linux')
  executable(join(dir, 'python3'), 'echo "terminal $*"; exit "${STATUS:-0}"')
  function run(client, extra = {}, status = 0, ...args) {
    const result = spawnSync('/bin/bash', [script, client, ...args], {
      env: { PATH: dir, HOME: dir, ...extra },
      encoding: 'utf8',
    })
    assert.equal(result.status, status, result.stderr)
    return result.stdout.trim().split('\n').filter(Boolean)
  }
  function install() {
    executable(join(target, 'kepos-web-host'), 'echo "web $*"; exit "${STATUS:-0}"')
    executable(join(target, 'kepos-native'), 'exit 99')
  }
  function assets() {
    for (const file of ['owner/index.html', 'guest/guest.html', 'frame/diagram.js']) {
      const dist = join(runner, 'web/dist')
      mkdirSync(join(dist, file.split('/')[0]), { recursive: true })
      writeFileSync(join(dist, file), 'asset')
    }
  }
  function buildTools() {
    executable(join(dir, 'node'), 'echo "ui $*"; exit "${UI:-0}"')
    executable(join(dir, 'cargo'), 'echo "cargo $*"; exit "${BUILD:-0}"')
  }
  return { run, install, assets, buildTools }
}

const terminal = 'terminal -B tools/kepos-terminal'
const native = terminal + ' --native'
const ui = 'ui tools/qwen-runner/web/build.mjs --ensure'

test('installed web and terminal need no build tools, remote terminal needs no local core', (t) => {
  const { run, install, assets } = fixture(t)
  assert.deepEqual(run('terminal', { KEPOS_SERVER: 'https://test.invalid' }), [terminal])
  assert.deepEqual(run('terminal', {}, 1), [])
  install()
  assert.deepEqual(run('terminal'), [native])
  assert.deepEqual(run('web', {}, 1), [])
  assert.deepEqual(run('web', {}, 0, '--public-check'), ['web --public-check'])
  assets()
  assert.deepEqual(run('web'), ['web'])
  assert.deepEqual(run('web', {}, 0, '--home'), ['web --home'])
  assert.deepEqual(run('web', {}, 0, '--math'), ['web --math'])
  assert.deepEqual(run('web', {}, 1, '--guest', '--quick'), [])
  assert.deepEqual(run('web', {}, 1, '--unknown'), [])
})

test('source launcher builds only the requested binary and keeps later launches offline', (t) => {
  const { run, install, buildTools } = fixture(t)
  buildTools()
  assert.match(run('web', { BUILD: '1' }, 1)[1], /^cargo build --locked /)
  install()
  const check = 'cargo build --frozen --release --features web-host --bin '
  assert.deepEqual(run('web'), [ui, check + 'kepos-web-host --target-dir target', 'web'])
  assert.deepEqual(run('terminal'), [check + 'kepos-native --target-dir target', native])
  assert.deepEqual(run('terminal', { KEPOS_SERVER: 'https://test.invalid' }), [terminal])
})

test('failed build or owner exit never falls through to a second runtime', (t) => {
  const { run, install, buildTools } = fixture(t)
  install()
  buildTools()
  assert.deepEqual(run('web', { UI: '12' }, 12), [ui])
  for (const kind of ['web', 'terminal']) {
    const failed = run(kind, { BUILD: '1' }, 1)
    assert.match(failed.at(-1), /^cargo /)
    const launched = run(kind, { STATUS: '23' }, 23)
    assert.deepEqual(launched, [...failed, kind === 'web' ? 'web' : native])
  }
})
