// Parse a private copy of the proposed set. Never import, evaluate or run
// generated code. Both parsers run a fixed host script with a bounded lifetime.
import { execFile } from 'node:child_process'
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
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
const python = `import ast, importlib.machinery, json, pathlib, sys
names = sys.argv[1:]
local = {n[:-3] for n in names}
for name in names:
    try:
        text = pathlib.Path(name).read_text(encoding="utf-8")
        tree = ast.parse(text, filename=name)
        compile(tree, name, "exec", dont_inherit=True)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                deps = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                deps = [node.module or ""] if not node.level else [""]
            else:
                continue
            for dep in deps:
                base = dep.split(".")[0]
                if (dep in local or base in sys.builtin_module_names or
                    base and importlib.machinery.PathFinder.find_spec(base, sys.path) is not None):
                    continue
                print(json.dumps([name, "dependency", node.lineno]))
                sys.exit(0)
    except SyntaxError as e:
        print(json.dumps([name, "syntax", e.lineno]))
        sys.exit(0)
print("[]")`

// SourceTextModule parses static imports without resolving or evaluating them.
const javascript = `const fs = require('node:fs'), vm = require('node:vm')
const files = process.argv.slice(1)
for (const name of files.filter(n=>/\\.m?js$/i.test(n))) {
  const source = fs.readFileSync(name,'utf8')
  let imports
  try {
    imports = new vm.SourceTextModule(source).dependencySpecifiers
  } catch {
    console.log(JSON.stringify([name,'syntax']))
    process.exit(0)
  }
  for(const dep of imports) {
    if (!dep.startsWith('.') && !dep.startsWith('/')) continue
    if(!dep.startsWith('./') || !files.includes(dep.slice(2))) {
      console.log(JSON.stringify([name,'dependency']))
      process.exit(0)
    }
  }
}
console.log("[]")`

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
