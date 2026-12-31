import { useLayoutEffect, useRef, useState } from 'react'
import { tr } from '../i18n'
import { validTopic } from './dialogueScene'

export function FamiliarTopics({ avoid, apply }: { avoid: string[]; apply: (topics: string[]) => void }) {
  const panel = useRef<HTMLDetailsElement>(null)
  const [text, edit] = useState(avoid.join(', '))
  const list = [
    ...new Set(
      text
        .split(/[,，]/u)
        .map((s) => s.trim().replace(/\s+/gu, ' '))
        .filter(Boolean),
    ),
  ]
  const valid = list.length <= 12 && list.every((s) => validTopic(s) && /[\p{L}\p{N}]/u.test(s))
  return (
    <details className="art-mix" ref={panel}>
      <summary>
        {tr('Новая область на каждой карточке')} · {tr('Пропускать темы')}
        {avoid.length ? ' · ' + avoid.length : ''} ▾
      </summary>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!valid) return
          panel.current!.open = false
          apply(list)
        }}
      >
        <p>
          {tr('Какие темы вам уже знакомы? До 12 тем через запятую. Этот список получит выбранная модель.')}
        </p>
        <div>
          <input
            aria-label={tr('Знакомые темы')}
            maxLength={972}
            value={text}
            onChange={(e) => edit(e.target.value)}
            placeholder={tr('Темы через запятую')}
          />
          <button type="submit" disabled={!valid}>
            {tr('Применить')}
          </button>
        </div>
        {!valid && <p role="alert">{tr('До 12 тем по 80 символов.')}</p>}
      </form>
    </details>
  )
}

// One editable question per displayed card. Freeze the slide before editing
// so automatic playback cannot redirect a question to a different subject.
export function DiscoveryQuestion({
  suggestion,
  focus,
  send,
  disabled,
  focused,
}: {
  suggestion?: string
  focus: () => void
  send: (value: string) => void
  disabled: boolean
  focused: boolean
}) {
  const [text, edit] = useState(suggestion ?? '')
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const box = input.current!
    const resize = () => {
      box.style.height = 'auto'
      box.style.height = box.scrollHeight + 'px'
    }
    resize()
    let width = box.clientWidth
    const observer = new ResizeObserver(() => {
      if (width === box.clientWidth) return
      width = box.clientWidth
      resize()
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [text])
  const question = text
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[?？]+$/u, '')
    .trim()
  return (
    <form
      className="art-dive"
      onSubmit={(e) => {
        e.preventDefault()
        if (question && [...question].length < 120 && !disabled) send(question + '?')
      }}
    >
      <button
        type="button"
        className="art-edit-question"
        title={tr('Изменить вопрос')}
        aria-label={tr('Изменить вопрос')}
        onClick={(e) => {
          e.stopPropagation()
          input.current?.focus()
          input.current?.select()
        }}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4" />
        </svg>
      </button>
      <textarea
        ref={input}
        rows={1}
        maxLength={120}
        value={text}
        aria-label={tr('Следующий вопрос')}
        onFocus={focus}
        placeholder={tr('Свой вопрос')}
        onChange={(e) => edit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }
        }}
      />
      <button type="submit" disabled={disabled || !question || [...question].length >= 120}>
        {focused ? tr('Спросить') : tr('Углубиться')} ↓
      </button>
    </form>
  )
}
