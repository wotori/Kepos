import { tr } from '../i18n'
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
  addToQueue?: () => void
  stop: () => void
  notice: string
  children?: ReactNode
  preview?: ReactNode
  addFile?: (file: File) => void
  fileTool?: ReactNode
  modeControl?: ReactNode
  agentMode?: boolean
  voice?: ReactNode
  queued?: boolean
  enqueue?: boolean
  label?: string
  disabled?: boolean
  sendDisabled?: boolean
  focus?: number
}
export function Composer({
  continuation,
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
  addToQueue,
  stop,
  notice,
  label,
  disabled,
  sendDisabled,
  focus,
  children,
  preview,
  addFile,
  fileTool,
  modeControl,
  agentMode,
  voice,
  queued,
  enqueue,
}: Props) {
  const input = useRef<HTMLTextAreaElement>(null)
  const queueHint = tr('В очередь · Ctrl+Tab или Ctrl+Enter (⌘Enter на Mac)')
  useLayoutEffect(() => {
    const field = input.current!
    field.style.height = 'auto'
    if (value) field.style.height = field.scrollHeight + 'px'
  }, [value])
  useLayoutEffect(() => {
    if (focus) input.current!.focus({ preventScroll: true })
  }, [focus])
  const reply = {
    continuation,
    replyLength,
    setReplyLength,
    autoTokens,
    tokenCeiling:
      power && !continuation?.budget?.threadsOnly
        ? ceiling(power.mode, power.engine === 'airllm')
        : tokenCeiling,
  }
  const action = queued
    ? tr('Снять с очереди')
    : busy
      ? tr('Стоп')
      : enqueue
        ? tr('В очередь')
        : tr('Отправить')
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
          {preview}
          <textarea
            onPaste={(event) => {
              const file = event.clipboardData.files[0]
              if (file && addFile) {
                event.preventDefault()
                addFile(file)
              }
            }}
            onDragOver={(event) => {
              if (addFile && event.dataTransfer.types.includes('Files')) event.preventDefault()
            }}
            onDrop={(event) => {
              const file = event.dataTransfer.files[0]
              if (file && addFile) {
                event.preventDefault()
                addFile(file)
              }
            }}
            ref={input}
            id="input"
            aria-label={tr('Сообщение')}
            value={value}
            disabled={disabled}
            onChange={(event) => change(event.target.value)}
            rows={model ? 1 : 2}
            maxLength={label ? 4000 : 8000}
            placeholder={
              agentMode
                ? busy
                  ? tr('Следующая задача · Ctrl+Enter')
                  : tr('Задайте вопрос или поручите задачу…')
                : busy && addToQueue
                  ? tr('Следующий вопрос · Ctrl+Enter')
                  : label
                    ? tr('Задайте вопрос…')
                    : tr('Напишите сообщение…')
            }
            aria-keyshortcuts={addToQueue ? 'Control+Tab Control+Enter Meta+Enter' : undefined}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.shiftKey) return
              if (
                addToQueue &&
                !event.altKey &&
                ((event.ctrlKey && event.key === 'Tab') ||
                  ((event.ctrlKey || event.metaKey) && event.key === 'Enter'))
              ) {
                if (!value.trim() || disabled || sendDisabled) return
                event.preventDefault()
                if (!event.repeat) addToQueue()
                return
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                if (!busy) event.currentTarget.form?.requestSubmit()
              }
            }}
          />
          <div id="bar">
            {fileTool}
            {modeControl}
            {model ? (
              <ComposerOptions {...reply} power={power} model={model} />
            ) : (
              <>
                {power ? (
                  <PowerSelector {...power} />
                ) : (
                  <span id="label">{label ?? tr('Enter отправляет · Shift + Enter переносит строку')}</span>
                )}
                <ReplyControl {...reply} disabled={disabled} />
              </>
            )}
            {voice}
            {busy && addToQueue && (
              <button
                className="queue-add"
                type="button"
                aria-label={tr('Добавить в очередь')}
                title={queueHint}
                disabled={disabled || sendDisabled || !value.trim()}
                onClick={() => {
                  addToQueue()
                  input.current?.focus({ preventScroll: true })
                }}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M4 5h16M4 11h10M4 17h6m7-3v7m-3.5-3.5h7" />
                </svg>
              </button>
            )}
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
