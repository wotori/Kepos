import { tr, uiText } from '../i18n'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { replyLengths } from '../../../client/prompt.mjs'
import { profiles } from '../state/energy'
import { PowerSelector, type PowerControl } from './Energy'
import { ReplyControl, type ReplyProps } from './ReplyControl'
import './composer-options.css'

function GenerationOptions({ continuation, replyLength, autoTokens, tokenCeiling }: ReplyProps) {
  const budget = continuation?.budget
  const update = continuation?.setBudget
  if (!budget || !update) return null
  const calls = continuation.enabled ? (budget.maxCalls ?? 3) : 1
  const explicit = typeof replyLength === 'string' ? replyLengths[replyLength].tokens : replyLength.tokens
  const total = Math.min(
    explicit ?? (tokenCeiling == null && autoTokens ? autoTokens * calls : Infinity),
    tokenCeiling ?? Infinity,
    budget.maxTokens ?? Infinity,
  )
  return (
    <details className="generation-budget">
      <summary>
        {tr('Бюджет ответа')}
        {Number.isFinite(total) ? ' · ' + tr('до') + ' ' + total + ' ' + tr('ток.') : ''}
      </summary>
      <label>
        {tr('Контекст')}
        <select
          value={budget.contextTokens ?? ''}
          onChange={(e) => update({ ...budget, contextTokens: Number(e.target.value) || undefined })}
        >
          <option value="">{tr('Авто')}</option>
          {[2048, 4096, 8192, 16384, 32768].map((n) => (
            <option key={n} value={n}>
              {n / 1024}K
            </option>
          ))}
        </select>
      </label>
      <small>{tr('Предел зависит от модели. Большое окно требует больше памяти.')}</small>
      {(tokenCeiling != null || budget.threadsOnly) && (
        <>
          <label className="reasoning-row">
            {tr('Ограничивать длину по профилю питания')}
            <input
              type="checkbox"
              checked={!budget.threadsOnly}
              onChange={(e) => update({ ...budget, threadsOnly: !e.currentTarget.checked })}
            />
          </label>
          <small>
            {budget.threadsOnly
              ? tr('Лимит питания снят. Длинные ответы могут расходовать больше энергии.')
              : tr('Профиль питания ограничивает весь ответ до') + ' ' + tokenCeiling + ' ' + tr('ток.')}
          </small>
        </>
      )}
      <label>
        {tr('Вызовы')}
        <select
          disabled={!continuation.enabled}
          value={calls}
          onChange={(e) => update({ ...budget, maxCalls: Number(e.target.value) })}
        >
          {!continuation.enabled && <option value={1}>1</option>}
          {[2, 3].map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </label>
      <label>
        {tr('Токены на все части')}
        <select
          value={budget.maxTokens ?? ''}
          onChange={(e) => update({ ...budget, maxTokens: Number(e.target.value) || undefined })}
        >
          <option value="">{tr('Авто')}</option>
          {[1024, 2048, 4096, 6144, 8192].map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </label>
      <label>
        {tr('Время генерации, с')}
        <select
          value={budget.maxSeconds ?? 300}
          onChange={(e) => update({ ...budget, maxSeconds: Number(e.target.value) })}
        >
          {[30, 60, 120, 300].map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </label>
      <button type="button" className="minor" onClick={() => update({})}>
        {tr('Сбросить бюджет')}
      </button>
    </details>
  )
}

export type ModelControl = {
  name: string
  picker: ReactNode
  host?: { name: string; status: string; refresh: () => void }
  thinking?: { enabled: boolean; reason: string; change: (enabled: boolean) => void }
}

export function ComposerOptions({
  model,
  power,
  ...reply
}: ReplyProps & { model: ModelControl; power?: PowerControl }) {
  const [open, show] = useState(false)
  const group = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const length = reply.replyLength
  const label = uiText(replyLengths[typeof length === 'string' ? length : length.mode].label)
  const limit =
    typeof length === 'string' ? '' : ' · ' + Math.min(length.tokens, reply.tokenCeiling ?? Infinity)
  const mode = power && power.mode !== 'standard' ? uiText(profiles[power.mode].name) : ''
  const { thinking } = model
  const summary = [
    model.name,
    label + limit,
    thinking && (thinking.enabled ? tr('Обдумать') : tr('Сразу')),
    mode,
  ]
    .filter(Boolean)
    .join(' · ')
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
        aria-label={tr('Модель и ответ ·') + ' ' + summary}
        onClick={() => {
          if (!open) model.host?.refresh()
          show(!open)
        }}
      >
        <span className="model-title">{model.name}</span>
        <span className="length-title">
          {label}
          {limit}
        </span>
        {thinking?.enabled && <span className="thinking-on">{tr('Обдумать')}</span>}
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
      <div hidden={!open} id="generationOptions" role="group" aria-label={tr('Модель и ответ')}>
        {model.host && (
          <div className="model-host">
            <span dir="auto">{model.host.name}</span>
            <span role="status">{model.host.status}</span>
          </div>
        )}
        <div className="model-row">{model.picker}</div>
        <ReplyControl {...reply} />
        {reply.continuation && (
          <div className="reasoning-option">
            <label className="reasoning-row">
              {tr('Продолжать автоматически')}
              <input
                type="checkbox"
                checked={reply.continuation.enabled}
                onChange={(e) => reply.continuation?.change(e.currentTarget.checked)}
              />
            </label>
            <small>
              {reply.continuation.budget?.threadsOnly
                ? tr('Длина ответа задаётся отдельно от питания.')
                : !reply.continuation.budget &&
                    length === 'auto' &&
                    reply.tokenCeiling == null &&
                    reply.autoTokens &&
                    reply.continuation.enabled
                  ? tr('До трёх частей по') + ' ' + reply.autoTokens + ' ' + tr('токенов')
                  : tr('Явный лимит и ограничение питания действуют на весь ответ.')}
            </small>
            <GenerationOptions {...reply} />
          </div>
        )}
        {thinking && (
          <div className="reasoning-option" role="group" aria-label={tr('Размышления модели')}>
            <div className="reasoning-row">
              <span>{tr('Как ответить')}</span>
              <div>
                <button type="button" aria-pressed={!thinking.enabled} onClick={() => thinking.change(false)}>
                  {tr('Сразу')}
                </button>
                <button
                  type="button"
                  aria-pressed={thinking.enabled}
                  disabled={!!thinking.reason}
                  aria-describedby="reasoning-hint"
                  onClick={() => thinking.change(true)}
                >
                  {tr('Обдумать')}
                </button>
              </div>
            </div>
            <small id="reasoning-hint">
              {thinking.reason ||
                (thinking.enabled
                  ? tr('Общий лимит на размышления и ответ.')
                  : tr('По умолчанию без размышлений.'))}
            </small>
          </div>
        )}
        {power && (
          <div className="power-row">
            <span>{tr('Энергия')}</span>
            <PowerSelector {...power} threadsOnly={reply.continuation?.budget?.threadsOnly} />
          </div>
        )}
      </div>
    </div>
  )
}
