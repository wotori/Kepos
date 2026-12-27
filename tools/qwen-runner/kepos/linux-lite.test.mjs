import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ggufRuntime } from '../library.mjs'

const script = readFileSync(new URL('../linux-lite.sh', import.meta.url), 'utf8')

test('laptop preset uses the installed server, preserves the standard GGUF profile', () => {
  const { flags, candidates } = ggufRuntime(true, '/home/test')
  const tag = script.match(/^build=(b\d+)$/m)[1]
  assert.equal(candidates[0], '/home/test/.local/share/kepos/llama-' + tag + '/llama-server')
  for (const [name, value] of Object.entries({
    '--ctx-size': '2048',
    '--threads': '2',
    '--threads-batch': '2',
    '--gpu-layers': '0',
  })) {
    assert.equal(flags[flags.indexOf(name) + 1], value)
  }
  assert.ok(flags.includes('--no-warmup'))
  assert.deepEqual(ggufRuntime(false).flags, ['--ctx-size', '8192'])
})

test(
  'Linux setup resumes a partial model, verifies before publishing and reuses the result offline',
  { skip: process.platform !== 'linux' },
  (t) => {
    const home = mkdtempSync(join(tmpdir(), 'kepos lite-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const server = ggufRuntime(true, home).candidates[0]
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
