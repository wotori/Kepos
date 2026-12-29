import { tr, useLanguage } from '../i18n'
import {
  createContext,
  Fragment,
  memo,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { parse, tableAt, type Part, type Blocks } from './parser'
import { CodeBlock } from './CodeBlock'
import { Formula, inline } from './Inline'
import type { Answer } from '../state/answer'

export const Visuals = createContext<{
  plot: (expression: string) => void
  diagram: (source: string) => ReactNode
} | null>(null)

function Table({ data }: { data: NonNullable<ReturnType<typeof tableAt>> }) {
  const row = (values: string[], index: number, Cell: 'td' | 'th') => (
    <tr key={index}>
      {data.align.map((textAlign, i) => (
        <Cell key={i} scope={Cell === 'th' ? 'col' : undefined} style={{ textAlign }}>
          {inline(values[i] ?? '')}
        </Cell>
      ))}
    </tr>
  )
  return (
    <div className="table">
      <table>
        <thead>{row(data.head, 0, 'th')}</thead>
        <tbody>{data.rows.map((values, i) => row(values, i, 'td'))}</tbody>
      </table>
    </div>
  )
}

function prose({ value, live }: Part) {
  // Some models flatten the header, separator and rows into a single line.
  const lines = value.split('\n').flatMap((line) => {
    if (/^\s*\|.*\|\s+\|\s*:?-{3,}/.test(line)) {
      const parts = line.split(/(?<=\|)[ \t]+(?=\|)/)
      if (tableAt(parts, 0)) return parts
    }
    return [line]
  })
  const nodes: ReactNode[] = []
  let afterTable = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      data = tableAt(lines, i),
      last = live && i === lines.length - 1
    if (i && !data && !afterTable) nodes.push('\n')
    afterTable = !!data
    if (data) {
      nodes.push(<Table key={i} data={data} />)
      i += data.rows.length + 1
    } else if (/^#{1,6}\s+/.test(line)) {
      nodes.push(
        <strong key={i} className="heading">
          {inline(line.replace(/^#{1,6}\s+/, ''), last)}
        </strong>,
      )
    } else nodes.push(<Fragment key={i}>{inline(line.replace(/^[-*] /, '• '), last)}</Fragment>)
  }
  return nodes
}

const Block = memo(function Block({ part }: { part: Part }) {
  useLanguage()
  const visuals = useContext(Visuals)
  const { type, value } = part
  if (type === 'prose') return <>{prose(part)}</>
  if (type === 'math') return <Formula source={value.trim()} block />
  if (type === 'plot' && visuals)
    return (
      <button className="plot-button" onClick={() => visuals.plot(value.trim())}>
        {tr('↗ Построить график ·') + ' '}
        {value.trim().slice(0, 100)}
      </button>
    )
  if (type === 'mermaid' && visuals) return <>{visuals.diagram(value.trimEnd())}</>
  if (part.language === undefined || !value) return <pre>{value.trimEnd()}</pre>
  // Drop only the line break separating the closing fence from its contents.
  const source = part.end === undefined ? value : value.replace(/\n$/, '')
  return <CodeBlock source={source} language={part.language} />
})

export const Markdown = memo(function Markdown({ text, live = false }: { text: string; live?: boolean }) {
  const cache = useRef<Blocks>(undefined)
  const parsed = parse(text, live, cache.current)
  useLayoutEffect(() => {
    cache.current = live ? parsed : undefined
  }, [parsed, live])
  return (
    <>
      {parsed.parts.map((part, index) => (
        <Block key={index} part={part} />
      ))}
    </>
  )
})
// The caller supplies the blockquote. Render only the excerpt, without
// launching visualizations or changing the stored citation or its offsets.
export function QuotedMarkdown({ text }: { text: string }) {
  return (
    <Visuals.Provider value={null}>
      <Markdown text={text.startsWith('> ') ? text.replace(/^> /gm, '') : text} />
    </Visuals.Provider>
  )
}

export function Streaming({ answer }: { answer: Answer }) {
  const text = useSyncExternalStore(answer.subscribe, answer.snapshot)
  return (
    <>
      {text ? (
        <Markdown text={text} live />
      ) : (
        <span className="stream-wait" role="status" aria-label={tr('Модель готовит ответ…')} />
      )}
      <span className="stream-caret" aria-hidden="true" />
    </>
  )
}
