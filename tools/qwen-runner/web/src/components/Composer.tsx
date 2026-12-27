import { replyLengths, type ReplyLength } from '../../../kepos/prompt.mjs'
import { useLayoutEffect, useRef, type ReactNode } from 'react'

type Props = {
  replyLength: ReplyLength
  setReplyLength: (length: ReplyLength) => void
  value: string
  change: (text: string) => void
  busy: boolean
  send: () => void
  stop: () => void
  notice: string
  children?: ReactNode
  queued?: boolean
  enqueue?: boolean
  label?: string
  disabled?: boolean
  focus?: number
}
export function Composer({
  replyLength,
  setReplyLength,
  value,
  change,
  busy,
  send,
  stop,
  notice,
  label,
  disabled,
  focus,
  children,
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
        if (!disabled) (busy ? stop : send)()
      }}
    >
      <div className="wrap">
        {children}
        <div id="notice" role="status">
          {notice}
        </div>
        <div id="box">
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
            <span id="label">{label ?? 'Enter отправляет · Shift + Enter переносит строку'}</span>
            <label className="reply-length">
              <span>Ответ</span>
              <select
                aria-label="Длина ответа"
                disabled={disabled}
                value={replyLength}
                title={'Длина ответа · ' + replyLengths[replyLength].hint}
                onChange={(event) => setReplyLength(event.target.value as ReplyLength)}
              >
                {Object.entries(replyLengths).map(([key, profile]) => (
                  <option key={key} value={key}>
                    {profile.label}
                  </option>
                ))}
              </select>
            </label>
            <button id="send" disabled={disabled} className={busy ? 'stop' : ''}>
              {queued ? 'Снять с очереди' : busy ? 'Стоп' : enqueue ? 'В очередь ↑' : 'Отправить ↑'}
            </button>
          </div>
        </div>
      </div>
    </form>
  )
}
