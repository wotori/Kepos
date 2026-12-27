import { useState } from 'react'
import { maxReplyTokens, replyLengths, type ReplyLength, type ReplyMode } from '../../../kepos/prompt.mjs'

export type ReplyProps = {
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
  const value = limit ? 'до ' + limit + ' токенов' : 'лимит сервера'
  return (
    <div className="reply-length" role="group" aria-label="Параметры ответа">
      <span className="reply-mode" title={profile.hint}>
        {profile.label}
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
          aria-label="Длина ответа"
          aria-valuetext={profile.label + ' · ' + profile.hint + ' · ' + value}
          title={'Длина ответа · ' + profile.hint + ' · ' + value}
          disabled={disabled}
          onChange={(event) => setReplyLength(modes[event.currentTarget.valueAsNumber])}
        />
      </div>
      <label
        className="reply-limit"
        data-automatic={!limit || undefined}
        title={'Максимум от 1 до ' + tokenCeiling + ' токенов. Очистите поле для сброса.'}
      >
        <span>до</span>
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={tokenCeiling}
          step={1}
          aria-label="Лимит токенов"
          placeholder={cleared ? '' : 'авто'}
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
        <span>ток.</span>
      </label>
    </div>
  )
}
