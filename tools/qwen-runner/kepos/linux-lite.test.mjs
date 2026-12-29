import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const script = readFileSync(new URL('../linux-lite.sh', import.meta.url), 'utf8')

test('the installed Linux runner matches the pinned Lite setup', () => {
  const tag = script.match(/^build=(b\d+)$/m)[1]
  const launch = readFileSync(new URL('../../kepos-core/src/store/native/models/launch.rs', import.meta.url), 'utf8')
  assert.ok(launch.includes('llama-' + tag + '/llama-server'))
  assert.match(script, /export KEPOS_LITE=1\s+exec make kepos\s/)
})

test(
  'Linux setup resumes a partial model, verifies before publishing and reuses the result offline',
  { skip: process.platform !== 'linux' },
  (t) => {
    const home = mkdtempSync(join(tmpdir(), 'kepos lite-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const tag = script.match(/^build=(b\d+)$/m)[1]
    const server = join(home, '.local/share/kepos/llama-' + tag + '/llama-server')
    const bin = join(home, 'tools/qwen-runner')
    const folder = join(home, '.local/share/kepos/models')
    for (const dir of [bin, folder, join(server, '..')]) mkdirSync(dir, { recursive: true })
    const stub = (name, body) => writeFileSync(name, '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 })
    stub(server, '[[ $1 == --version ]]')
    stub(join(bin, 'df'), 'echo 20000000000')
    stub(
      join(bin, 'curl'),
      `
      [[ $* == *"--continue-at -"*"huggingface.co/unsloth/"* ]]
      [[ ! -e "$HOME/request" ]]
      echo "$*" > "$HOME/request"
      while [[ "$1" != --output ]]; do shift; done
      printf "UF" >> "$2"
    `,
    )
    const path = join(bin, 'linux-lite.sh')
    const digest = createHash('sha256').update('GGUF').digest('hex')
    writeFileSync(path, script.replace(/digest=[a-f0-9]{64}/g, 'digest=' + digest))
    const setup = (model) =>
      execFileSync('bash', [path, 'setup'], {
        env: { HOME: home, MODEL: model, PATH: bin + ':/usr/bin:/bin' },
        stdio: 'pipe',
      })
    setup('')
    assert.throws(() => setup('invalid'))
    assert.equal(existsSync(join(home, 'request')), false)
    const name = join(folder, 'gemma-4-26B-A4B-it-UD-IQ2_M.gguf')
    writeFileSync(name + '.part', 'GG')
    setup('26b')
    assert.equal(readFileSync(name, 'utf8'), 'GGUF')
    assert.equal(existsSync(name + '.part'), false)
    setup('26b')
    writeFileSync(name, 'different')
    assert.throws(() => setup('26b'), /SHA-256/)
    assert.equal(readFileSync(name, 'utf8'), 'different')
    rmSync(join(home, 'request'))
    assert.throws(() => setup('1b'), /SHA-256/)
    assert.equal(existsSync(join(folder, 'gemma-3-1b-it-Q4_K_M.gguf')), false)
  },
)
