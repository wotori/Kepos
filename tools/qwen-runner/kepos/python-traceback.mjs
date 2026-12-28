// Shared by the composer and host. Parse a single Python failure as data.
// Only prose outside the transcript can request an edit. No shell is invoked
// and only the entry script (never a later library frame) can be the target.
const header = 'Traceback (most recent call last):'
const frame = /^\s*File "([^"\r\n]+)", line (\d{1,8})(?:, in ([^\r\n]+))?\s*$/
const exception = /^(?:\w+\.)*\w*(?:Error|Exception|Interrupt|Exit|Warning)(?::.*)?$/
const prompt = /^(?:[➜❯]\s*(?:[\w.@:~/-]+\s*)?|(?:[\w.@:~/-]+\s*)?[$%]\s*)$/
const launch = /^(.*?)\bpython(?:3(?:\.\d+)?)?\s+(?:'([^']+)'|"([^"]+)"|(\S+))$/i
const fence = /^\x60{3}(?:python|py|text|console|shell|zsh|bash)?$/i

// Match the usual shell spelling ~/... against an absolute Python frame.
// The workspace still checks the actual home, version and branch permissions.
function matches(command, entry) {
  if (command === entry) return true
  return command.startsWith('~/') && command === entry.replace(/^\/(?:Users|home)\/[^/]+\//, '~/')
}

/** @param {string} text */
export function pythonTraceback(text) {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
  const start = lines.findIndex((line) => line.trim() === header)
  if (start < 0 || lines.slice(start + 1).some((line) => line.trim() === header)) return
  let end = start + 1
  let entry = ''
  const frames = []
  while (end < lines.length) {
    const row = lines[end].match(frame)
    if (!row) break
    entry ||= row[1]
    end++
    // At most one echoed source line and an optional 3.11+ position marker.
    const source = /^(?: {4}|\t)/.test(lines[end]) && !frame.test(lines[end]) ? lines[end++].trim() : ''
    if (/^\s+[~^]+$/.test(lines[end])) end++
    if (row[1] === entry)
      frames.push({ line: Number(row[2]), function: row[3]?.slice(0, 100), source: source.slice(0, 200) })
  }
  if (!entry.endsWith('.py') || !exception.test(lines[end])) return
  const error = lines[end++].slice(0, 512)
  const before = lines
    .slice(0, start)
    .map((s) => s.trim())
    .filter(Boolean)
  const after = lines
    .slice(end)
    .map((s) => s.trim())
    .filter(Boolean)
  let name = entry
  const command = before.at(-1)?.match(launch)
  if (command) {
    name = command[2] ?? command[3] ?? command[4]
    if ((command[1] && !prompt.test(command[1])) || !matches(name, entry)) return
    before.pop()
  }
  if (/^Last login: [A-Za-z]{3} [A-Za-z]{3} +\d+ [\d:]+ on \w+$/.test(before.at(-1) ?? '')) before.pop()
  if (prompt.test(after[0] ?? '')) after.shift()
  if (fence.test(before.at(-1) ?? '')) {
    if (after.shift() !== '\x60\x60\x60') return
    before.pop()
  }
  const instruction = [...before, ...after].join(' ').trim()
  if (!instruction) return
  return { name, instruction, diagnostic: { error, frames: frames.slice(-8) } }
}
