import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { smoke } from './smoke.mjs'

const mac = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')
const python =
  mac &&
  ['/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer'].some((dir) =>
    existsSync(
      dir +
        '/Library/Frameworks/Python3.framework/Versions/Current/Resources/Python.app/Contents/MacOS/Python',
    ),
  )
const check = (source, signal) => smoke({ name: '~/demo.py', source, signal })

test('smoke refuses shell scripts and never falls back to an unisolated runtime', async () => {
  assert.equal((await smoke({ name: 'x.sh', source: 'echo ok' })).status, 'unavailable')
  if (!mac) assert.equal((await check('print(1)')).status, 'unavailable')
})

test('smoke rejects invalid durations before selecting a runtime', async () => {
  for (const checkSeconds of [null, false, true, '2', [2], -1, 0, 1.5, 4, 6, NaN, Infinity]) {
    await assert.rejects(smoke({ name: 'demo.py', source: 'print(1)', checkSeconds }), RangeError)
  }
})

test('smoke honors the selected time window and reports its duration', { skip: !python }, async () => {
  const run = (checkSeconds, source) => smoke({ name: 'demo.py', source, checkSeconds })
  const [silent, finished, running] = await Promise.all([
    run(1, 'import time; time.sleep(30)'),
    run(3, 'import time; time.sleep(2.1); print("frame")'),
    run(5, 'import time; time.sleep(3); print("frame"); time.sleep(30)'),
  ])
  assert.equal(silent.status, 'failed')
  assert.match(silent.detail, /за 1 секунду\./)
  assert.equal(finished.status, 'ok')
  assert.equal(running.status, 'running')
  assert.match(running.detail, /через 5 секунд\./)
})

test(
  'smoke returns a bounded Python diagnostic and suppresses program output',
  { skip: !python },
  async () => {
    const success = await check('import random, time, math\nprint("private output")')
    assert.equal(success.status, 'ok')
    assert.doesNotMatch(success.detail, /private output/)
    const failure = await check(
      'print("private output")\nraise ValueError("\\033[31mtest\\033[0m" + "a" * 500)',
    )
    assert.equal(failure.status, 'failed')
    assert.match(failure.detail, /2.*ValueError: test/)
    assert.doesNotMatch(failure.detail, /\x1b|private output|kepos-smoke/)
    assert.ok(failure.detail.length <= 400)
  },
)

test('smoke denies host reads, writes, network sockets and child commands', { skip: !python }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'kepos-private-'))
  const path = join(folder, 'fixture.txt')
  t.after(() => {
    unlinkSync(path)
    rmdirSync(folder)
  })
  writeFileSync(path, 'test secret')
  const result = await check(`import os, subprocess, socket
path=${JSON.stringify(path)}
assert 'PATH' not in os.environ
assert os.getcwd() == os.environ['HOME']
for access in [lambda: open(path).read(),lambda: open(path,'w'),lambda: open('sibling.txt','w'),
               lambda: socket.socket().bind(('127.0.0.1',0)),lambda: subprocess.run(['/usr/bin/true'])]:
    try:
        access()
    except (PermissionError, BlockingIOError):
        continue
    raise AssertionError("operation not isolated")
`)
  assert.equal(result.status, 'ok', result.detail)
  assert.equal(readFileSync(path, 'utf8'), 'test secret')
})

test(
  'smoke bounds noisy output, stops an animation, and honors cancellation',
  { skip: !python },
  async () => {
    const noisy = await check('while True: print("x"*1024)')
    assert.equal(noisy.status, 'failed')
    assert.match(noisy.detail, /вывода/)
    const running = await check('import time\nwhile True:\n    print("frame")\n    time.sleep(.1)')
    assert.equal(running.status, 'running')
    assert.match(running.detail, /через 2 секунды\./)
    const control = new AbortController()
    const job = check('import time; time.sleep(30)', control.signal)
    setTimeout(() => control.abort(), 100)
    await assert.rejects(job, { name: 'AbortError' })
    await assert.rejects(check('print(1)', control.signal), { name: 'AbortError' })
  },
)

test('smoke runs JS as a single isolated module and reports launch errors', { skip: !mac }, async (t) => {
  const ok = await smoke({ name: 'demo.mjs', source: 'import assert from "node:assert"; assert.ok(true)' })
  if (ok.status === 'unavailable') return t.skip('Node runtime unavailable in sandbox')
  assert.equal(ok.status, 'ok')
  const failed = await smoke({ name: 'demo.js', source: 'throw new TypeError("bad value")' })
  assert.equal(failed.status, 'failed')
  assert.match(failed.detail, /TypeError: bad value/)
})
