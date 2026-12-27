import { useEffect, useRef, useState, type ReactNode } from 'react'
import { replyLengths } from '../../../kepos/prompt.mjs'
import { profiles } from '../state/energy'
import { PowerSelector, type PowerControl } from './Energy'
import { ReplyControl, type ReplyProps } from './ReplyControl'
import './composer-options.css'

export type ModelControl = { name: string; picker: ReactNode }

export function ComposerOptions({
  model,
  power,
  ...reply
}: ReplyProps & { model: ModelControl; power?: PowerControl }) {
  const [open, show] = useState(false)
  const group = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const length = reply.replyLength
  const label = replyLengths[typeof length === 'string' ? length : length.mode].label
  const limit =
    typeof length === 'string' ? '' : ' · ' + Math.min(length.tokens, reply.tokenCeiling ?? Infinity)
  const mode = power && power.mode !== 'standard' ? profiles[power.mode].name : ''
  const summary = [model.name, label + limit, mode].filter(Boolean).join(' · ')
  useEffect(() => {
    if (!open) return
    const dismiss = (event: Event) => {
      if (!group.current?.contains(event.target as Node)) show(false)
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      show(false)
      toggle.current?.focus()
    }
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss)
    }
  }, [open])
  return (
    <div ref={group} className="composer-options">
      <button
        ref={toggle}
        type="button"
        className="options-toggle"
        aria-expanded={open}
        aria-controls="generationOptions"
        title={summary}
        aria-label={'Модель и ответ · ' + summary}
        onClick={() => show(!open)}
      >
        <span className="model-title">{model.name}</span>
        <span className="length-title">
          {label}
          {limit}
        </span>
        {mode && <span className="mode-title">{mode}</span>}
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          fill="none"
          aria-hidden
        >
          <path d="m4 10 4-4 4 4" />
        </svg>
      </button>
      <div hidden={!open} id="generationOptions" role="group" aria-label="Модель и ответ">
        <div className="model-row">{model.picker}</div>
        <ReplyControl {...reply} />
        {power && (
          <div className="power-row">
            <span>Энергия</span>
            <PowerSelector {...power} />
          </div>
        )}
      </div>
    </div>
  )
}
