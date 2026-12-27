import { CopyCode } from '../components/CopyAnswer'

export function CodeBlock({ source, language }: { source: string; language: string }) {
  // Captions use CSS so host.textContent and saved annotation offsets stay unchanged.
  return (
    <div className="code-block">
      <div className="code-tools" data-language={language || 'Код'}>
        <CopyCode text={source} />
      </div>
      <pre>{source.trimEnd()}</pre>
    </div>
  )
}
