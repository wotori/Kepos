import { tr, uiText } from '../i18n'
import type { GenerationBudget } from '../state/energy'
import { useState } from 'react'
import { maxReplyTokens, replyLengths, type ReplyLength, type ReplyMode } from '../../../client/prompt.mjs'

export type ReplyProps = {
  continuation?: {
    enabled: boolean
    change: (enabled: boolean) => void
    budget?: GenerationBudget
    setBudget?: (value: GenerationBudget) => void
  }
  replyLength: ReplyLength
  setReplyLength: (length: ReplyLength) => void
  autoTokens?: number
  tokenCeiling?: number
}

const modes = Object.keys(replyLengths) as ReplyMode[]

export function ReplyControl({
  replyLength,
  setReplyLength,
  autoTokens,
  tokenCeiling = maxReplyTokens,
  disabled,
}: ReplyProps & { disabled?: boolean }) {
  const [cleared, setCleared] = useState(false)
  const custom = typeof replyLength !== 'string'
  const mode = custom ? replyLength.mode : replyLength
  const profile = replyLengths[mode]
  const preset = profile.tokens ?? autoTokens ?? (tokenCeiling < maxReplyTokens ? tokenCeiling : undefined)
  const limit = custom ? Math.min(tokenCeiling, replyLength.tokens) : preset && Math.min(preset, tokenCeiling)
  const value = limit ? tr('до') + ' ' + limit + ' ' + tr('токенов') : tr('лимит сервера')
  return (
    <div className="reply-length" role="group" aria-label={tr('Параметры ответа')}>
      <span className="reply-mode" title={uiText(profile.hint)}>
        {uiText(profile.label)}
      </span>
      <div className="reply-track">
        <div className="reply-stops" aria-hidden="true">
          {modes.map((key) => (
            <i key={key} />
          ))}
        </div>
        <input
          type="range"
          min={0}
          max={modes.length - 1}
          step={1}
          value={modes.indexOf(mode)}
          aria-label={tr('Длина ответа')}
          aria-valuetext={uiText(profile.label) + ' · ' + uiText(profile.hint) + ' · ' + value}
          title={tr('Длина ответа ·') + ' ' + uiText(profile.hint) + ' · ' + value}
          disabled={disabled}
          onChange={(event) => setReplyLength(modes[event.currentTarget.valueAsNumber])}
        />
      </div>
      <label
        className="reply-limit"
        data-automatic={!limit || undefined}
        title={tr('Максимум от 1 до') + ' ' + tokenCeiling + ' ' + tr('токенов. Очистите поле для сброса.')}
      >
        <span>{tr('до')}</span>
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={tokenCeiling}
          step={1}
          aria-label={tr('Лимит токенов')}
          placeholder={cleared ? '' : tr('авто')}
          disabled={disabled}
          value={cleared ? '' : (limit ?? '')}
          data-custom={custom || undefined}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            const { value, valueAsNumber } = event.currentTarget
            setCleared(!value)
            if (!value) return setReplyLength(mode)
            const tokens = Math.max(1, Math.min(tokenCeiling, Math.round(valueAsNumber)))
            setReplyLength({ mode, tokens })
          }}
          onBlur={() => setCleared(false)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.form?.querySelector('textarea')?.focus()
            }
          }}
        />
        <span>{tr('ток.')}</span>
      </label>
    </div>
  )
}
