export function cells(line?: string): string[] {
  if (!line?.includes('|')) return []
  const row = ['']
  let code = false
  line = line.trim()
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\' && line[i + 1] === '|') {
      row[row.length - 1] += line[++i]
      continue
    }
    if (c === '`') code = !code
    if (!code && c === '|') row.push('')
    else row[row.length - 1] += c
  }
  if (!row.at(-1)) row.pop()
  if (!row[0]) row.shift()
  return row.map((cell) => cell.trim())
}
export function tableAt(lines: string[], index: number) {
  const head = cells(lines[index]),
    sep = cells(lines[index + 1])
  if (!head.length || head.length !== sep.length || !sep.every((s) => /^:?-{3,}:?$/.test(s))) return
  const rows = []
  for (let i = index + 2; i < lines.length; i++) {
    const row = cells(lines[i])
    if (!row.length || row.length > head.length) break
    rows.push(row)
  }
  const align: ('left' | 'right' | 'center')[] = sep.map((s) =>
    s.endsWith(':') ? (s.startsWith(':') ? 'center' : 'right') : 'left',
  )
  return { head, rows, align }
}

export type Part = {
  type: 'prose' | 'math' | 'plot' | 'mermaid' | 'pre'
  value: string
  end?: number
  live?: boolean
  language?: string
}
// A blank line outside a block or a closing fence seals a prefix. The last
// paragraph stays editable: the following line may turn it into a table.
export function* markdownParts(text: string, live: boolean): Generator<Part> {
  let start = 0,
    match
  const markers = /```|\$\$|\\\[|\n\n/g
  while ((match = markers.exec(text))) {
    const mark = match[0]
    if (mark === '\n\n') {
      yield { type: 'prose', value: text.slice(start, markers.lastIndex), end: markers.lastIndex }
      start = markers.lastIndex
      continue
    }
    const fence = mark === '```',
      close = mark === '\\[' ? '\\]' : mark
    const from = fence ? text.indexOf('\n', markers.lastIndex) + 1 : markers.lastIndex
    const to = from ? text.indexOf(close, from) : -1
    if (to < 0 && !live && (!fence || !from)) continue
    if (match.index > start) yield { type: 'prose', value: text.slice(start, match.index) }
    const lang = fence ? text.slice(markers.lastIndex, from).trim().toLowerCase() : 'math'
    const language = fence ? lang.split(/\s+/, 1)[0].slice(0, 40) : undefined
    if (to < 0) {
      // Keep unfinished code and display math inert, including plot/Mermaid.
      yield { type: 'pre', value: from ? text.slice(from) : '', language }
      return
    }
    const type = ['tex', 'math', 'latex'].includes(lang)
      ? 'math'
      : lang === 'plot' || lang === 'mermaid'
        ? lang
        : 'pre'
    start = markers.lastIndex = to + close.length
    yield { type, value: text.slice(from, to), end: start, language }
  }
  if (start < text.length) yield { type: 'prose', value: text.slice(start), live }
}

// Reparse only the open suffix. The prefix object identities are memo keys for React.
export type Blocks = { source: string; parts: Part[]; sealed: number; offset: number }
export function parse(source: string, live: boolean, previous?: Blocks): Blocks {
  source = source.replace(/\r\n/g, '\n')
  const prior = previous && source.startsWith(previous.source) ? previous : undefined
  const parts = prior?.parts.slice(0, prior.sealed) ?? []
  let offset = prior?.offset ?? 0,
    sealed = parts.length
  const base = offset
  for (const part of markdownParts(source.slice(base), live)) {
    parts.push(part)
    if (part.end !== undefined) {
      offset = base + part.end
      sealed = parts.length
    }
  }
  return { parts, source, sealed, offset }
}
