import { useEffect, useState } from 'react'
import { Modal } from './Modal'

export function CopyAnswer({ text }: { text: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle')
  useEffect(() => {
    if (status !== 'copied') return
    const timer = window.setTimeout(() => setStatus('idle'), 1800)
    return () => clearTimeout(timer)
  }, [status])

  async function copy() {
    try {
      // Use the original Markdown. Rendered math and diagrams can duplicate or omit text.
      await navigator.clipboard.writeText(text)
      setStatus('copied')
    } catch {
      // A guest on LAN HTTP may have no Clipboard API at all.
      setStatus('manual')
    }
  }

  const copied = status === 'copied'
  return (
    <>
      <button
        type="button"
        className="copy-answer"
        data-copied={copied || undefined}
        title="Скопировать весь ответ в Markdown"
        aria-label="Скопировать весь ответ"
        onClick={copy}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {copied ? (
            <path d="m3 10 4.5 4.5L17 5" />
          ) : (
            <>
              <rect x="7" y="7" width="10.5" height="11" rx="2" />
              <path d="M12.5 4.5V4a2 2 0 0 0-2-2h-6a2 2 0 0 0-2 2v6.5a2 2 0 0 0 2 2H5" />
            </>
          )}
        </svg>
        <span aria-live="polite">{copied ? 'Скопировано' : 'Копировать'}</span>
      </button>
      {status === 'manual' && (
        <Modal id="manualAnswer" title="Скопировать ответ" close={() => setStatus('idle')}>
          <p>
            Браузер не разрешил автоматическое копирование. Нажмите ⌘C или Ctrl+C либо выберите «Копировать» в
            меню выделения.
          </p>
          <textarea
            aria-label="Весь ответ в Markdown"
            data-focus
            readOnly
            value={text}
            onFocus={(event) => event.currentTarget.select()}
          />
        </Modal>
      )}
    </>
  )
}
