import { PowerSelector, type PowerControl } from './Energy'
import { ceiling } from '../state/energy'
import { ReplyControl, type ReplyProps } from './ReplyControl'
import { useLayoutEffect, useRef, type ReactNode } from 'react'

type Props = ReplyProps & {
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
        <div id="box">
          {fileTool}
          {voice}
          <textarea
            ref={input}
            id="input"
            aria-label="Сообщение"
            value={value}
            disabled={disabled}
            onChange={(event) => change(event.target.value)}
            rows={2}
            maxLength={label ? 4000 : 8000}
            placeholder={label ? 'Задайте вопрос…' : 'Напишите или продиктуйте сообщение…'}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (!busy) event.currentTarget.form?.requestSubmit()
              }
            }}
          />
          <div id="bar">
            {power ? (
              <PowerSelector {...power} />
            ) : (
              <span id="label">{label ?? 'Enter отправляет · Shift + Enter переносит строку'}</span>
            )}
            <ReplyControl
              {...{
                replyLength,
                setReplyLength,
                autoTokens,
                tokenCeiling: power ? ceiling(power.mode, power.engine === 'airllm') : tokenCeiling,
                disabled,
              }}
            />
            <button id="send" disabled={disabled || (!busy && sendDisabled)} className={busy ? 'stop' : ''}>
              {queued ? 'Снять с очереди' : busy ? 'Стоп' : enqueue ? 'В очередь ↑' : 'Отправить ↑'}
            </button>
          </div>
        </div>
      </div>
    </form>
  )
}
