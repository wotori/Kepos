// End-to-end probes use the real Rust controller and the private PTY created
// by smoke(). No keyboard input, model, or files from a user's workspace.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { smoke } from '../../qwen-runner/kepos/smoke.mjs'
import { candidate, harness } from '../../qwen-runner/kepos/harness.mjs'
import { inspectScreen } from '../../qwen-runner/kepos/core-screen.mjs'

const python =
  process.platform === 'darwin' &&
  existsSync('/usr/bin/sandbox-exec') &&
  ['/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer'].some((dir) =>
    existsSync(
      dir +
        '/Library/Frameworks/Python3.framework/Versions/Current/Resources/Python.app/Contents/MacOS/Python',
    ),
  )
const options = { name: 'demo.py', interactive: true, probe: 'wasd', checkSeconds: 2 }
const move = 'draw(screen, 1)'
const wait = 'while True: screen.getch()'

function game(onD = move, onQ = 'return') {
  return `import curses, os, sys
assert sys.stdin.isatty() and sys.stdout.isatty() and not sys.stderr.isatty()
assert os.get_terminal_size() == (100, 32)
print("private-diagnostic", file=sys.stderr)

def draw(screen, x):
    screen.addstr(2, 4, "private-frame")
    screen.addstr(4, 4, "." * x + "@" + "." * (4 - x))
    screen.refresh()

def play(screen):
    assert screen.getmaxyx() == (32, 100)
    draw(screen, 0)
    assert screen.getch() == ord("d")
    ${onD}
    assert screen.getch() == ord("q")
    ${onQ}

curses.wrapper(play)
`
}

function expectStatus(result, status, label) {
  assert.doesNotMatch(JSON.stringify(result), /private-frame|private-diagnostic|kepos-smoke-|\\u001b/)
  assert.equal(result.status, status, label + ' — ' + result.detail)
}

async function expectFailures(cases) {
  const results = await Promise.all(Object.values(cases).map((source) => smoke({ ...options, source })))
  Object.keys(cases).forEach((label, index) => expectStatus(results[index], 'failed', label))
}

test('only an interactive Python check can request the fixed wasd probe', async () => {
  for (const override of [
    { probe: null },
    { probe: false },
    { probe: '' },
    { probe: 'dq' },
    { probe: ['wasd'] },
    { interactive: false },
    { interactive: undefined },
    { name: 'demo.js' },
    { name: 'demo.sh' },
  ]) {
    await assert.rejects(smoke({ ...options, ...override, source: 'pass' }), TypeError)
  }
})

test('byte offsets exclude teardown and reject oversized, missing or broken UTF-8 evidence', async () => {
  const before = Buffer.from('Кадр @.\r')
  const after = Buffer.from('Кадр .@')
  const output = Buffer.concat([before, after, Buffer.from('\x1b[2Jprivate-cleanup')])
  const offsets = before.length + ' ' + (before.length + after.length) + '\n'
  expectStatus(await inspectScreen({ output, offsets }), 'ok', 'changed')
  for (const invalid of ['', '0 1\n', '12 1\n', '1 2\n', '2 32769\n', '1 2\n1 2\n'])
    expectStatus(await inspectScreen({ output, offsets: invalid }), 'failed', 'bad offsets')
})

async function prepare(question, { check, rust = true, existing = false } = {}) {
  const data = { question, model: 'fixture' }
  const intent = candidate(data)
  const commits = [],
    events = [],
    inputs = []
  const task = await harness({
    data,
    intent,
    rust,
    check,
    emit: (event) => events.push(event),
    files: {
      action: () => ({
        name: 'demo.py',
        source: existing ? game() : null,
        interactive: existing,
        validate() {},
        commit(_target, text) {
          commits.push(text)
          return { name: 'demo.py', version: 'checked', command: 'python3 demo.py' }
        },
      }),
    },
    messages: [{ role: 'user', content: question }],
    generate: async (_model, messages, _signal, emit, _limit, _meter, { properties }) => {
      if (properties.tool) return emit(JSON.stringify({ tool: intent.operation }))
      const input = JSON.parse(messages.at(-1).content)
      inputs.push(input)
      emit(JSON.stringify({ source: input.diagnostic ? game() : game('pass') }))
    },
  })
  assert.deepEqual(commits, [])
  const receipt = task.finish({ id: 'fixture', branch: 'root' })
  assert.doesNotMatch(JSON.stringify({ events, receipt }), /private-|curses|screen.getch/)
  return { receipt, inputs, commits }
}

test('a failed behavior check is repaired before the only publication', { skip: !python }, async () => {
  const run = await prepare('Создай игру змейка в demo.py')
  assert.equal(run.inputs.length, 2)
  assert.equal(run.inputs[1].source, game('pass'))
  assert.match(run.inputs[1].diagnostic, /поле не изменилось/)
  assert.deepEqual(run.commits, [game()])
  assert.equal(run.receipt.execution.check, 'passed')
  assert.match(run.receipt.text, /После D.*После Q/)
})

test('implicit key presses are limited to fresh interactive Rust drafts with launch permission', async () => {
  const checks = []
  const check = async ({ probe }) => {
    checks.push(probe)
    return { status: 'ok', detail: 'done' }
  }
  const no = await prepare('Создай игру змейка в demo.py без запуска', { check })
  assert.equal(no.receipt.execution.check, 'skipped')
  assert.deepEqual(checks, [])
  await prepare('Создай файл demo.py', { check })
  await prepare('Запусти demo.py', { check, existing: true })
  await prepare('Создай игру змейка в demo.py', { check, rust: false })
  await prepare('Создай игру змейка в demo.py', { check })
  assert.deepEqual(checks, [undefined, undefined, undefined, 'wasd'])
})

test(
  'only the explicit probe moves the marker with d and exits cleanly with q',
  { skip: !python },
  async () => {
    const source = game()
    const [active, passive] = await Promise.all([
      smoke({ ...options, source }),
      smoke({ ...options, source, probe: undefined, checkSeconds: 1 }),
    ])
    expectStatus(active, 'ok', 'movement and clean exit')
    expectStatus(passive, 'running', 'ordinary launch sends no input')
  },
)

test('the second frame must change visible cells', { skip: !python }, async () => {
  await expectFailures({
    silent: game('pass'),
    blank: game('screen.clear(); screen.refresh()'),
    repaint: game('screen.clear(); draw(screen, 0)'),
    cursor: game('screen.move(15, 20); screen.refresh()'),
  })
})

test('the game must wait for q and then exit cleanly', { skip: !python }, async () => {
  await expectFailures({
    early: game('return'),
    exitBeforeQ: game(move + '; return'),
    errorOnD: game('raise ValueError("movement")'),
    ignoredQ: game(move, wait),
    errorOnQ: game(move, 'raise ValueError("exit")'),
  })
})

test(
  'a blocked probe can be cancelled and cannot resume on an aborted signal',
  { skip: !python },
  async () => {
    const controller = new AbortController()
    const run = () => smoke({ ...options, source: game(wait), signal: controller.signal })
    const pending = run()
    const timer = setTimeout(() => controller.abort(), 150)
    try {
      await assert.rejects(pending, { name: 'AbortError' })
      await assert.rejects(run(), { name: 'AbortError' })
    } finally {
      clearTimeout(timer)
    }
  },
)
