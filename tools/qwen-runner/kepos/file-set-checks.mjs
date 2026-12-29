// Parse a private copy of the proposed set. Never import, evaluate or run
// generated code. Both parsers run a fixed host script with a bounded lifetime.
import { execFile } from 'node:child_process'
import { readFileSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { FileError, maxFileChars } from './workspace.mjs'
import { supported } from './file-request.mjs'

// Conservative even on case-sensitive disks so a project stays portable
// between macOS and Linux. Names can never choose a directory.
export function validFileNames(names) {
  if (!Array.isArray(names) || names.length < 2 || names.length > 6) return false
  const keys = new Set()
  for (const name of names) {
    if (typeof name !== 'string' || Buffer.byteLength(name) > 240 || !supported.test(name)) return false
    keys.add(name.normalize('NFC').toLowerCase())
  }
  return keys.size === names.length
}

const run = promisify(execFile)
const python = readFileSync(new URL('../../kepos-core/sandbox/check-set.py', import.meta.url), 'utf8')

// SourceTextModule parses static imports without resolving or evaluating them.
const javascript = readFileSync(new URL('../../kepos-core/sandbox/check-set.js', import.meta.url), 'utf8')

export class SetDiagnostic extends FileError {
  constructor(name, detail) {
    super(name + ' · ' + detail)
    this.file = name
  }
}

async function parse(command, args, dir, names, signal) {
  signal.throwIfAborted()
  let result
  try {
    const { stdout } = await run(command, args, {
      cwd: dir,
      signal,
      timeout: 3000,
      maxBuffer: 16384,
      killSignal: 'SIGKILL',
      env: {
        LANG: 'en_US.UTF-8',
        HOME: dir,
        TMPDIR: dir,
        PATH: '/usr/bin:/bin',
      },
    })
    result = JSON.parse(stdout)
    if (!Array.isArray(result)) throw Error('parser')
  } catch {
    signal.throwIfAborted()
    throw new FileError('Не удалось проверить синтаксис. Проверьте доступность Python 3 и Node.js.')
  }
  if (!result.length) return
  const [name, kind, line] = result
  if (!names.includes(name)) throw new FileError('Некорректный результат проверки.')
  const reason =
    kind === 'dependency' ? 'Импорт требует отсутствующий файл или модуль.' : 'Ошибка синтаксиса.'
  throw new SetDiagnostic(name, reason + (Number.isInteger(line) ? ' Строка ' + line + '.' : ''))
}

function staticLinks({ name, after }, names) {
  const ext = extname(name).toLowerCase()
  if (ext === '.json') {
    try {
      JSON.parse(after)
    } catch {
      throw new SetDiagnostic(name, 'Ошибка синтаксиса JSON.')
    }
    return
  }
  const link =
    ext === '.css'
      ? /@import\s+(?:url\(\s*)?["']([^"']+)["']/giu
      : /<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']/giu
  if (!['.css', '.htm', '.html'].includes(ext)) return
  for (const [, value] of after.matchAll(link)) {
    if (/^(?:[\w+.-]+:|\/\/|#)/.test(value)) continue
    const path = value.split(/[?#]/)[0].replace(/^\.\//, '')
    if (!names.includes(path)) throw new SetDiagnostic(name, 'Ссылка ведёт за пределы набора файлов.')
  }
}

export async function checkFileSet(rows, signal) {
  signal.throwIfAborted()
  const names = rows.map((row) => row.name)
  if (!validFileNames(names)) throw new FileError('Некорректный список файлов.')
  const py = names.filter((name) => /\.py$/i.test(name))
  const checks = []
  const dir = mkdtempSync(join(tmpdir(), 'kepos-set-'))
  const written = []
  try {
    for (const row of rows) {
      if (
        typeof row.after !== 'string' ||
        !row.after.trim() ||
        row.after.length > maxFileChars ||
        !row.after.isWellFormed() ||
        row.after.includes('\0')
      )
        throw new SetDiagnostic(row.name, 'Нужен непустой текстовый файл до 16 384 символов.')
      const file = join(dir, row.name)
      writeFileSync(file, row.after, { mode: 0o400, flag: 'wx' })
      written.push(file)
      staticLinks(row, names)
    }
    if (py.length) {
      await parse('/usr/bin/python3', ['-ISB', '-X', 'utf8', '-c', python, ...py], dir, names, signal)
      checks.push('Python · синтаксис и имена модулей')
    }
    if (names.some((name) => /\.m?js$/i.test(name))) {
      await parse(
        process.execPath,
        ['--no-warnings', '--experimental-vm-modules', '-e', javascript, ...names],
        dir,
        names,
        signal,
      )
      checks.push('JavaScript · синтаксис и статические локальные импорты')
    }
    if (names.some((name) => /\.json$/i.test(name))) checks.push('JSON · синтаксис')
    if (names.some((name) => /\.(?:html?|css)$/i.test(name)))
      checks.push('HTML и CSS · локальные ссылки скриптов и стилей')
    checks.push('Все файлы · имена, формат текста и размер. Код не запускался.')
    return checks
  } finally {
    for (const path of written) unlinkSync(path)
    rmdirSync(dir)
  }
}
