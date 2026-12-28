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

test('smoke requires an explicit boolean for the interactive policy', async () => {
  for (const interactive of [null, 1, 'true', {}])
    await assert.rejects(smoke({ name: 'game.py', source: 'print(1)', interactive }), TypeError)
})

test(
  'a pasted Python binding error is checked even when the failing handler never fires',
  { skip: !python },
  async () => {
    const traceback = { error: 'TypeError: Viewer.refresh() takes 0 positional arguments but 1 was given' }
    const source = [
      'class Viewer:',
      '    def on_key(self):',
      '        self.refresh()',
      '    def refresh():',
      '        pass',
      'print("frame")',
    ].join('\n')
    const run = (source) => smoke({ name: 'viewer.py', source, traceback })
    const bad = await run(source)
    assert.equal(bad.status, 'failed')
    assert.match(bad.detail, /TypeError: .*refresh\(self\)/)
    assert.equal((await run(source.replace('def refresh()', 'def refresh(self)'))).status, 'ok')
    assert.equal(
      (await run(source.replace('def refresh()', '@staticmethod\n    def refresh()'))).status,
      'ok',
    )
  },
)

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
               lambda: os.open('/dev/tty',os.O_RDWR),lambda: os.open('/dev/ptmx',os.O_RDWR),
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

test('Python gets a private 100x32 terminal for termios and curses', { skip: !python }, async () => {
  const result = await check(`import curses, os, select, sys, termios, tty
assert sys.stdin.isatty() and sys.stdout.isatty() and not sys.stderr.isatty()
assert os.get_terminal_size(0) == os.get_terminal_size(1) == (100, 32)
before = termios.tcgetattr(sys.stdin)
tty.setcbreak(sys.stdin)
assert not select.select([sys.stdin], [], [], 0)[0]
termios.tcsetattr(sys.stdin, termios.TCSADRAIN, before)
def play(screen):
    assert screen.getmaxyx() == (32, 100)
    screen.addstr(1, 1, "private frame")
    screen.refresh()
    curses.ungetch(ord('q'))
    assert screen.getch() == ord('q')
curses.wrapper(play)
`)
  assert.equal(result.status, 'ok', result.detail)
  assert.doesNotMatch(result.detail, /private frame|\x1b/)
})

test('interactive checks require a visible frame and a live game', { skip: !python }, async () => {
  const run = (source) => smoke({ name: 'game.py', source, interactive: true, checkSeconds: 1 })
  const game = (draw) => `import curses
def play(screen):
    ${draw}
    screen.refresh()
    screen.getch()
curses.wrapper(play)
`
  const [running, blank, early, broken] = await Promise.all([
    run(game('screen.addstr(2, 2, "private frame")')),
    run(game('screen.clear()')),
    run('print("private frame")'),
    run(game('screen.addstr(100, 100, "private frame")')),
  ])
  assert.equal(running.status, 'running', running.detail)
  assert.equal(blank.status, 'failed')
  assert.match(blank.detail, /Нет вывода/)
  assert.equal(early.status, 'failed')
  assert.match(early.detail, /завершилась/)
  assert.equal(broken.status, 'failed')
  assert.match(broken.detail, /Строка 3\. _curses\.error: .*ERR/)
  for (const result of [running, blank, early, broken])
    assert.doesNotMatch(result.detail, /private frame|\x1b/)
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
