import { tr } from '../i18n'
import { useLayoutEffect, useRef, useState } from 'react'

import { CodeBlock } from '../markdown/CodeBlock'

// Sandboxed diagrams have an opaque origin. Only the specific child window
// can request its own source. The frame never receives a session credential.
export function Diagram({ source }: { source: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [failed, fail] = useState(false)
  const [height, resize] = useState(150)
  useLayoutEffect(() => {
    function receive(event: MessageEvent) {
      const frame = ref.current?.contentWindow
      if (!frame || event.origin !== 'null' || event.source !== frame) return
      if (event.data?.ready) {
        const colors = getComputedStyle(document.body)
        frame.postMessage(
          { code: source, dark: colors.colorScheme !== 'light', background: colors.backgroundColor },
          '*',
        )
      } else if (event.data?.failed) fail(true)
      else if (Number.isFinite(event.data?.height)) resize(Math.min(1600, Math.max(36, event.data.height)))
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [source])
  return (
    <>
      {!failed && (
        <iframe
          className="diagram"
          src="/diagram"
          loading="lazy"
          ref={ref}
          height={height}
          title={tr('Диаграмма Mermaid')}
          sandbox="allow-scripts"
        />
      )}
      <details open={failed}>
        <summary>Mermaid · {failed ? tr('показан исходный текст') : tr('исходный текст')}</summary>
        <CodeBlock source={source} language="mermaid" />
      </details>
    </>
  )
}
