import { tr, uiText } from '../i18n'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Modal } from './Modal'

export function CopyAnswer({ text }: { text: string }) {
  return <CopyButton text={text} kind="answer" />
}

export function CopyCode({ text }: { text: string }) {
  return <CopyButton text={text} kind="code" />
}

export function CopyCommand({ text }: { text: string }) {
  return <CopyButton text={text} kind="command" />
}

const labels = {
  answer: { label: 'Скопировать весь ответ', selection: 'Весь ответ в Markdown' },
  code: { label: 'Скопировать код', selection: 'Код из блока' },
  command: { label: 'Скопировать команду запуска', selection: 'Команда запуска' },
}

function CopyButton({ text, kind }: { text: string; kind: keyof typeof labels }) {
  const [status, setStatus] = useState<{ mode: 'copied' | 'manual'; text: string }>()
  useEffect(() => {
    if (status?.mode !== 'copied') return
    const timer = window.setTimeout(() => setStatus(undefined), 1800)
    return () => clearTimeout(timer)
  }, [status])

  async function copy() {
    try {
      // Use the source snapshot at click time, even while the answer is streaming.
      await navigator.clipboard.writeText(text)
      setStatus({ mode: 'copied', text })
    } catch {
      // A guest on LAN HTTP may have no Clipboard API at all.
      setStatus({ mode: 'manual', text })
    }
  }

  const copied = status?.mode === 'copied' && status.text === text
  const label = uiText(labels[kind].label)
  const selection = uiText(labels[kind].selection)
  const code = kind === 'code'
  const caption = copied ? tr('Скопировано') : tr('Копировать')
  return (
    <>
      <button
        type="button"
        className={'copy-' + kind}
        data-caption={code ? caption : undefined}
        data-copied={copied || undefined}
        title={kind === 'answer' ? tr('Скопировать весь ответ в Markdown') : label}
        aria-label={code && copied ? tr('Код скопирован') : label}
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
        {!code && <span aria-live="polite">{caption}</span>}
      </button>
      {status?.mode === 'manual' &&
        createPortal(
          <Modal
            id="manualAnswer"
            title={kind === 'answer' ? tr('Скопировать ответ') : label}
            close={() => setStatus(undefined)}
          >
            <p>
              {tr(
                'Браузер не разрешил автоматическое копирование. Нажмите ⌘C или Ctrl+C либо выберите «Копировать» в меню выделения.',
              )}
            </p>
            <textarea
              aria-label={selection}
              data-focus
              readOnly
              value={status.text}
              onFocus={(event) => event.currentTarget.select()}
            />
          </Modal>,
          document.body,
        )}
    </>
  )
}
