import { createContext, useContext } from 'react'
import { CopyCode } from '../components/CopyAnswer'

export type Snippet = { source: string; language: string; turn?: string }
export const WriteCode = createContext<((snippet: Snippet) => void) | undefined>(undefined)

export function CodeBlock({ source, language }: { source: string; language: string }) {
  const write = useContext(WriteCode)
  // Captions use CSS so host.textContent and saved annotation offsets stay unchanged.
  return (
    <div className="code-block">
      <div className="code-tools" data-language={language || 'Код'}>
        {write && (
          <button
            type="button"
            className="write-code"
            title="Сохранить код в файл"
            aria-label="Сохранить код в файл"
            onClick={(event) =>
              write({
                source,
                language,
                turn: event.currentTarget.closest<HTMLElement>('.content')?.dataset.at,
              })
            }
          />
        )}
        <CopyCode text={source} />
      </div>
      <pre>{source.trimEnd()}</pre>
    </div>
  )
}
