import { ComposerOptions, type ModelControl } from './ComposerOptions'
import { PowerSelector, type PowerControl } from './Energy'
import { ceiling } from '../state/energy'
import { ReplyControl, type ReplyProps } from './ReplyControl'
import { useLayoutEffect, useRef, type ReactNode } from 'react'

type Props = ReplyProps & {
  model?: ModelControl
  power?: PowerControl
  value: string
  change: (text: string) => void
  busy: boolean
  send: () => void
  stop: () => void
  notice: string
  children?: ReactNode
  fileTool?: ReactNode
  voice?: ReactNode
  queued?: boolean
  enqueue?: boolean
  label?: string
  disabled?: boolean
  sendDisabled?: boolean
  focus?: number
}
export function Composer({
  model,
  power,
  replyLength,
  setReplyLength,
  autoTokens,
  tokenCeiling,
  value,
  change,
  busy,
  send,
  stop,
  notice,
  label,
  disabled,
  sendDisabled,
  focus,
  children,
  fileTool,
  voice,
  queued,
  enqueue,
}: Props) {
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const field = input.current!
    field.style.height = 'auto'
    if (value) field.style.height = field.scrollHeight + 'px'
  }, [value])
  useLayoutEffect(() => {
    if (focus) input.current!.focus({ preventScroll: true })
  }, [focus])
  const reply = {
    replyLength,
    setReplyLength,
    autoTokens,
    tokenCeiling: power ? ceiling(power.mode, power.engine === 'airllm') : tokenCeiling,
  }
  const action = queued ? 'Снять с очереди' : busy ? 'Стоп' : enqueue ? 'В очередь' : 'Отправить'
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (!disabled && (busy || !sendDisabled)) (busy ? stop : send)()
      }}
    >
      <div className="wrap">
        {children}
        <div id="notice" role="status">
          {notice}
        </div>
        <div id="box" className={model ? 'compact' : undefined}>
          <textarea
            ref={input}
            id="input"
            aria-label="Сообщение"
            value={value}
            disabled={disabled}
            onChange={(event) => change(event.target.value)}
            rows={model ? 1 : 2}
            maxLength={label ? 4000 : 8000}
            placeholder={label ? 'Задайте вопрос…' : 'Напишите сообщение…'}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (!busy) event.currentTarget.form?.requestSubmit()
              }
            }}
          />
          <div id="bar">
            {fileTool}
            {model ? (
              <ComposerOptions {...reply} power={power} model={model} />
            ) : (
              <>
                {power ? (
                  <PowerSelector {...power} />
                ) : (
                  <span id="label">{label ?? 'Enter отправляет · Shift + Enter переносит строку'}</span>
                )}
                <ReplyControl {...reply} disabled={disabled} />
              </>
            )}
            {voice}
            <button
              id="send"
              aria-label={action}
              title={action}
              disabled={disabled || (!busy && sendDisabled)}
              className={busy ? 'stop' : ''}
            >
              <span className={model ? 'action-label' : ''}>
                {action}
                {!busy && !model && ' ↑'}
              </span>
              {model && (
                <svg
                  width="21"
                  height="21"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  {busy ? (
                    <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
                  ) : (
                    <path d={enqueue ? 'M5 4h14M12 20V8m-6 6 6-6 6 6' : 'M12 20V4M5 11l7-7 7 7'} />
                  )}
                </svg>
              )}
            </button>
          </div>
        </div>
      </div>
    </form>
  )
}
