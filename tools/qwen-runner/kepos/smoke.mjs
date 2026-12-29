// A smoke test runs a copy, never a command or destination provided by the model.
// Only a verified platform launcher is supported. Never fall back to a bare interpreter.
import { execFile, spawn } from 'node:child_process'
import { readFileSync, existsSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { checkDurations } from './strategy-settings.mjs'
import { inspectScreen } from './core-screen.mjs'
import { CoreTransportError } from './core-transport.mjs'

const asset = name => readFileSync(new URL('../../kepos-core/sandbox/' + name, import.meta.url), 'utf8')
const profile = asset('base.sb')

// No permission to open terminals. The launcher supplies exactly one fresh
// slave device for termios, and ncurses needs the system xterm description.
const ttyProfile =
  profile +
  asset('tty.sb')
const ttyLauncher = fileURLToPath(new URL('../../kepos-core/sandbox/pty.py', import.meta.url))

const ready = 'KEPOS_READY\n'
const python = asset('runner.py')

export function hasSandbox() {
  return process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') && existsSync('/bin/ps')
}

// Inspect the same prerequisites as smoke(). Catalog reads never start Python.
export function supportsGameProbe() {
  try {
    return hasSandbox() && existsSync(ttyLauncher) && !!runtime('.py', '', 2, '')
  } catch {
    return false
  }
}

function runtime(ext, dir, checkSeconds, method) {
  if (ext === '.py') {
    // Use the framework binary directly. The xcrun shim would require spawning another process.
    for (const root of [
      '/Library/Developer/CommandLineTools',
      '/Applications/Xcode.app/Contents/Developer',
    ]) {
      const lib = root + '/Library/Frameworks/Python3.framework/Versions/Current'
      const bin = lib + '/Resources/Python.app/Contents/MacOS/Python'
      if (existsSync(bin))
        return {
          bin: realpathSync(bin),
          lib: realpathSync(lib),
          tty: true,
          args: ['-ISBu', '-c', python, method, String(checkSeconds)],
        }
    }
  } else if (ext === '.js' || ext === '.mjs') {
    return {
      bin: realpathSync(process.execPath),
      lib: dir,
      args: [
        '--permission',
        '--allow-fs-read=' + dir,
        '--no-addons',
        '--max-old-space-size=96',
        '-e',
        'require("node:fs").writeSync(2,"KEPOS_READY\\n");import("./main' + ext + '")',
      ],
    }
  }
}

const unavailable = { status: 'unavailable', detail: 'Изолированный запуск недоступен на этом компьютере.' }

function diagnostic(stderr, dir, exit) {
  // Keep the exception and position for a repair. Never paste source or the program's terminal output.
  const clean = stripVTControlCharacters(stderr.slice(-8192))
    .replaceAll(dir + '/', '')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
  const location = [...clean.matchAll(/main\.(?:py|m?js)(?:", line |:)(\d+)/g)].at(-1)?.[1]
  const error = clean
    .split('\n')
    .filter((line) => /^[\w.]*(?:Error|\.error|Exception|Exit|Interrupt|Warning)\b/.test(line))
    .at(-1)
  return (
    (location ? 'Строка ' + location + '. ' : '') +
    (error || 'Программа завершилась с ошибкой (' + exit + ').')
  ).slice(0, 400)
}

function check({ bin, lib, args, tty }, dir, signal, checkSeconds, interactive, probe, capture) {
  return new Promise((resolve) => {
    const sandbox = [
      '-D',
      'BIN=' + bin,
      '-D',
      'RT=' + lib,
      '-D',
      'TMP=' + dir,
      '-p',
      tty ? ttyProfile : profile,
      bin,
      ...args,
    ]
    const child = spawn(
      tty ? bin : '/usr/bin/sandbox-exec',
      tty ? ['-ISB', ttyLauncher, ...(probe ? ['--probe-wasd'] : []), ...sandbox] : sandbox,
      {
        cwd: dir,
        detached: !!tty,
        env: { HOME: dir, TMPDIR: dir, LANG: 'en_US.UTF-8', TERM: 'xterm' },
        stdio: probe ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      },
    )
    let bytes = 0,
      output = false,
      screen = '',
      stderr = '',
      result
    const chunks = []
    let offsets = ''
    if (probe) {
      child.stdio[3].on('data', (chunk) => {
        offsets = (offsets + chunk.toString('ascii')).slice(0, 32)
      })
      child.stdio[3].on('error', () => stop('failed', 'Не удалось получить результат проверки клавиш.'))
    }
    function stop(status, detail) {
      if (result || child.exitCode !== null || child.signalCode !== null) return
      result = { status, detail }
      child.kill('SIGKILL')
    }
    const abort = () => stop('failed', 'Проверка отменена.')
    signal?.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(() => {
      const unit = checkSeconds === 1 ? 'секунду' : checkSeconds === 5 ? 'секунд' : 'секунды'
      const duration = checkSeconds + ' ' + unit
      if (!stderr.includes(ready)) stop(unavailable.status, unavailable.detail)
      else if (capture) stop('failed', 'Программа не завершилась за отведённое время.')
      else if (probe)
        stop('failed', 'За ' + duration + ' игра не прошла проверку ввода. Ждите D и завершайте игру по Q.')
      else if (interactive ? hasFrame(screen) : output)
        stop('running', 'Программа начала вывод и остановлена через ' + duration + '.')
      else stop('failed', 'Нет вывода за ' + duration + '. Проверка остановлена.')
    }, checkSeconds * 1000)
    // Darwin does not enforce a portable address-space rlimit. Sample only this child.
    let sampling = false
    const memory = setInterval(() => {
      if (sampling || !child.pid || result) return
      sampling = true
      execFile(
        '/bin/ps',
        ['-o', 'rss=', '-p', String(child.pid)],
        { timeout: 500, env: { LC_ALL: 'C' } },
        (err, out) => {
          sampling = false
          if (err || !out.trim() || !Number.isFinite(Number(out)))
            stop(unavailable.status, unavailable.detail)
          else if (Number(out) > 256 * 1024) stop('failed', 'Проверка остановлена из-за расхода памяти.')
        },
      )
    }, 100)
    function count(chunk) {
      bytes += Buffer.byteLength(chunk)
      if (bytes > 128 * 1024) stop('failed', 'Превышен предел вывода при проверке.')
    }
    child.stdout.on('data', (chunk) => {
      count(chunk)
      output = true
      if ((probe || capture) && !result && bytes <= 128 * 1024) chunks.push(chunk)
      else if (!probe && interactive && !result) screen += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      count(chunk)
      if (!result) stderr += chunk
    })
    child.once('error', () => {
      result = unavailable
    })
    child.once('close', (code, killed) => {
      clearTimeout(timeout)
      clearInterval(memory)
      signal?.removeEventListener('abort', abort)
      if (result) return resolve(result)
      if (bytes > 128 * 1024)
        return resolve({ status: 'failed', detail: 'Превышен предел вывода при проверке.' })
      if (!stderr.includes(ready)) return resolve(unavailable)
      // Private evidence for one comparison. Never treat a partial line,
      // timeout or failed exit as proof, even if a prefix matched.
      if (capture && code === 0 && !killed) return resolve({ status: 'ok', stdout: Buffer.concat(chunks) })
      if (code === 0 && probe) return resolve({ output: Buffer.concat(chunks), offsets })
      if (code === 0 && interactive)
        return resolve({
          status: 'failed',
          detail: 'Игра завершилась до конца проверки. Игровой цикл должен работать до команды выхода.',
        })
      if (code === 0) return resolve({ status: 'ok', detail: 'Проверка завершена с кодом 0.' })
      // Only a measured nonzero exit can authorize a conditional repair.
      // Timeouts, signals and host resource limits never supply this evidence.
      resolve({
        status: 'failed',
        detail: capture ? 'Программа завершилась с ошибкой.' : diagnostic(stderr, dir, killed ?? code),
        ...(Number.isInteger(code) && code > 0 && !killed ? { exitCode: code } : {}),
      })
    })
  })
}

function hasFrame(screen) {
  // Ignore terminal setup, cursor movement, clear-screen and whitespace alone.
  const text = stripVTControlCharacters(screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''))
  return /[^\s\x00-\x1f\x7f-\x9f]/.test(text)
}

export async function smoke({
  name,
  source,
  signal,
  checkSeconds = 2,
  interactive = false,
  traceback,
  probe,
}) {
  signal?.throwIfAborted()
  if (typeof interactive !== 'boolean') throw new TypeError('Некорректный режим проверки запуска.')
  if (!checkDurations.includes(checkSeconds))
    throw new RangeError('Недопустимая длительность проверки запуска.')
  const ext = typeof name === 'string' ? extname(name).toLowerCase() : ''
  const capture = probe === 'stdout'
  if (capture ? interactive : probe !== undefined && (probe !== 'wasd' || !interactive || ext !== '.py'))
    throw new TypeError('Некорректный сценарий проверки ввода.')
  if (!['.py', '.js', '.mjs'].includes(ext))
    return { status: 'unavailable', detail: 'Проверка запуска доступна для Python и JavaScript.' }
  if (!hasSandbox()) return unavailable
  if (typeof source !== 'string' || source.length > 64000)
    return { status: 'failed', detail: 'Некорректный размер файла.' }
  let dir, file
  try {
    dir = mkdtempSync('/private/tmp/kepos-smoke-')
    const method = traceback?.error?.match(
      /^TypeError: (?:\w+\.)*(\w+)\(\) takes 0 positional arguments but 1 was given$/,
    )?.[1]
    const tool = runtime(ext, dir, checkSeconds, method ?? '')
    if (!tool) return unavailable
    file = join(dir, 'main' + ext)
    writeFileSync(file, source, { mode: 0o400, flag: 'wx' })
    // A pipe preserves exact bytes and supplies EOF. Never send keystrokes
    // or interpret terminal escape codes in an output assertion.
    const result = await check(
      capture ? { ...tool, tty: false } : tool,
      dir,
      signal,
      checkSeconds,
      interactive,
      probe === 'wasd',
      capture,
    )
    signal?.throwIfAborted()
    if (result.output) return await inspectScreen(result, signal)
    return result
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof CoreTransportError) throw error
    return unavailable
  } finally {
    if (file && existsSync(file)) unlinkSync(file)
    if (dir) rmdirSync(dir)
  }
}
