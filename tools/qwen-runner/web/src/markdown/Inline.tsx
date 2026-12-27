import { memo, useLayoutEffect, useRef, type ReactNode } from 'react'

declare global {
  interface Window {
    katex?: { render: (source: string, host: HTMLElement, options: object) => void }
  }
}
export const Formula = memo(function Formula({ source, block = false }: { source: string; block?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const host = ref.current!
    try {
      if (!window.katex) {
        host.textContent = source
        return
      }
      window.katex.render(source, host, {
        displayMode: block,
        output: 'mathml',
        trust: false,
        throwOnError: true,
        maxSize: 6,
        maxExpand: 500,
        strict: 'ignore',
      })
    } catch {
      host.textContent = source
    }
  }, [source, block])
  const math = <span ref={ref} />
  return block ? <div className="formula">{math}</div> : math
})

// Updating nodeValue collapses a user's active selection. Append to the same
// Text node while the model is still extending a line or an emphasis span.
function GrowingText({ value }: { value: string }) {
  const initial = useRef(value)
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const host = ref.current!
    const node = host.firstChild
    if (node instanceof Text && node.data === value) return
    if (node instanceof Text && value.startsWith(node.data)) node.appendData(value.slice(node.length))
    else host.textContent = value
  }, [value])
  return <span ref={ref}>{initial.current}</span>
}
const pattern =
  /\\\((.+?)\\\)|(?<![\\$])\$(?!\s)([^$\n]*?\S)\$(?![\d$])|(\*\*|\\\*\\\*)([^*\n]+?)\3|`([^`\n]+)`/g

// SVG labels and source lookup need the visible text, without React elements.
// Match only paired delimiters, preserving literal asterisks and code contents.
export function inlineText(line: string): string {
  return line.replace(pattern, (_, math, dollars, bold, content, code) =>
    bold ? inlineText(content) : (code ?? math ?? dollars),
  )
}

export function inline(line: string, live = false): ReactNode[] {
  const result: ReactNode[] = []
  const add = (value: string) => {
    if (value) result.push(live ? <GrowingText key={result.length} value={value} /> : value)
  }
  let i = 0
  for (const m of line.matchAll(pattern)) {
    add(line.slice(i, m.index))
    const key = result.length
    if (m[1] || m[2]) {
      const source = m[1] || m[2]
      const amount = source.match(
        /^([+−-]?\d+(?:[.,]\d+)?)\s*(°[СC]|[мкМГ]?(?:В|А|Ом|Гц|Вт|с|V|A|Hz|W|Ω)|мк[АВ]|[mkMG](?:V|A|Hz|W)|%)$/u,
      )
      if (amount) add(amount[1] + '\u00a0' + amount[2])
      else if (m[2] && /^[+−-]?\d+(?:[.,]\d+)?$/.test(source)) add(source)
      else result.push(<Formula key={key} source={source} />)
    } else if (m[3]) result.push(<strong key={key}>{inline(m[4], live)}</strong>)
    else result.push(<code key={key}>{live ? <GrowingText value={m[5]} /> : m[5]}</code>)
    i = m.index + m[0].length
  }
  const rest = line.slice(i)
  const open = live && rest.match(/(\*\*|\\\*\\\*)([^*\n]*?)(?:\\?\*)?$|`([^`\n]*)$/)
  if (open) {
    add(rest.slice(0, open.index))
    if (open[1]) result.push(<strong key={result.length}>{inline(open[2], true)}</strong>)
    else
      result.push(
        <code key={result.length}>
          <GrowingText value={open[3]} />
        </code>,
      )
  } else add(live ? rest.replace(/(?:\\?\*|``)$/, '') : rest)
  return result
}
