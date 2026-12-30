import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { tr } from '../i18n'
import type { DialogueScene } from '../api/owner'
import {
  cleanScene,
  downloadScene,
  isPresetTopic,
  matchScene,
  opening,
  original,
  parseScene,
  scenarios,
  sceneIssue,
} from './dialogueScene'
import './dialogue-studio.css'

export const palette = ['#93e7bd', '#96ccff', '#ffc072', '#efabb7', '#cab2ff', '#84dfed']

export type StartDialogue = (topic: string, scene: DialogueScene, thinking: boolean, store: boolean) => void

type Props = {
  model: string
  topic: string
  initial?: DialogueScene
  library?: () => void
  initialStore?: boolean
  initialThinking?: boolean
  start: StartDialogue
  cancel?: () => void
}

export function DialogueStudio({
  model,
  topic,
  initial,
  initialThinking = false,
  initialStore = true,
  library,
  start,
  cancel,
}: Props) {
  const [scene, setScene] = useState(initial ?? (topic.trim() ? original : opening.scene))
  const [store, setStore] = useState(initialStore)
  const [thinking, enable] = useState(initialThinking)
  const [subject, setSubject] = useState(initial || topic.trim() ? topic : opening.topic)
  const [error, report] = useState('')
  const [loading, load] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const people = scene.participants
  const data = cleanScene(scene)
  const issue = sceneIssue(data)
  const current = matchScene(scene)
  const choices = current?.group.questions
  const alternate =
    current && choices && choices.length > 1 ? choices[(current.index + 1) % choices.length] : undefined
  const custom = !!subject.trim() && !isPresetTopic(subject)

  function choose(next: { scene: DialogueScene; topic: string }) {
    setScene(next.scene)
    if (!custom) setSubject(next.topic)
    report('')
  }

  // Firefox versions without field-sizing must still show the full question
  // and the cast's goals on narrow screens, including after a preset change.
  useLayoutEffect(() => {
    const node = form.current
    if (!node || CSS.supports('field-sizing: content')) return
    const resize = () => {
      const fields = Array.from(node.querySelectorAll('textarea'))
      for (const field of fields) field.style.height = 'auto'
      const heights = fields.map((field) => field.scrollHeight + 2)
      fields.forEach((field, i) => {
        field.style.height = heights[i] + 'px'
      })
    }
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    resize()
    return () => observer.disconnect()
  }, [scene, subject])

  function update(participants: DialogueScene['participants']) {
    report('')
    setScene({ ...scene, participants })
  }

  function focus(index: number) {
    requestAnimationFrame(() =>
      form.current?.querySelectorAll<HTMLInputElement>('.scene-name input')[index]?.focus(),
    )
  }

  async function importFile(source: File) {
    load(true)
    report('')
    try {
      if (source.size > 16384) throw Error('size')
      const next = parseScene(await source.text())
      setScene(next)
      setSubject((value) => {
        if (value.trim() && !isPresetTopic(value)) return value
        return matchScene(next)?.topic ?? ''
      })
    } catch {
      report(tr('Не удалось открыть сцену. Нужен JSON до 16 КиБ с 2–4 собеседниками.'))
    } finally {
      load(false)
    }
  }

  return (
    <form
      className="scene-studio"
      ref={form}
      onSubmit={(e) => {
        e.preventDefault()
        if (!issue && !loading && subject.trim()) start(subject.trim(), data, thinking, store)
      }}
    >
      <div className="scene-storage">
        {library && (
          <button type="button" className="scene-history" onClick={library}>
            <span aria-hidden>↶</span>
            {tr('История диалогов')}
          </button>
        )}
        <button
          type="button"
          aria-pressed={store}
          onClick={() => setStore(!store)}
          title={store ? tr('Диалог сохраняется отдельно от чатов.') : tr('Этот диалог не сохранится.')}
        >
          <span aria-hidden>{store ? '●' : '○'}</span>
          {tr('Сохранять диалог')}
        </button>
      </div>
      <div className="scene-panes">
        <div className="scene-deck">
          <div className="scene-presets">
            {scenarios.map((group) => (
              <button
                key={group.name}
                type="button"
                disabled={loading}
                aria-pressed={current?.group === group}
                onClick={() => choose(group.questions[0])}
              >
                {tr(group.name)}
              </button>
            ))}
          </div>
          <div className="scene-actions">
            {current && alternate && (
              <button
                type="button"
                disabled={loading}
                className="scene-next"
                title={custom ? current.topic : alternate.topic}
                onClick={() => (custom ? setSubject(current.topic) : choose(alternate))}
              >
                <span aria-hidden>
                  {custom ? '↶' : current.index + 1 + ' / ' + current.group.questions.length}
                </span>
                {custom ? tr('Вопрос сцены') : tr('Другой вопрос')}
                {!custom && <span aria-hidden>→</span>}
              </button>
            )}
            <div className="scene-files">
              <input
                type="file"
                accept=".json,application/json"
                hidden
                ref={file}
                onChange={(e) => {
                  const source = e.target.files?.[0]
                  e.target.value = ''
                  if (source) void importFile(source)
                }}
              />
              <button type="button" disabled={loading} onClick={() => file.current?.click()}>
                {tr('Открыть JSON')}
              </button>
              <button type="button" disabled={!!issue || loading} onClick={() => downloadScene(data)}>
                {tr('Скачать сцену')}
              </button>
            </div>
          </div>
        </div>
        {error && <div role="alert">{error}</div>}
        <label className="scene-subject">
          <span>{tr('Тема')}</span>
          <textarea
            rows={1}
            aria-label={tr('Своя тема')}
            required
            maxLength={80}
            placeholder={tr('О чём поспорим?')}
            value={subject}
            onChange={(e) => setSubject(e.target.value.replace(/\n/g, ' '))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                form.current?.requestSubmit()
              }
            }}
          />
        </label>
        <label className="scene-setting">
          <span>{tr('Обстановка')}</span>
          <textarea
            value={scene.setting ?? ''}
            rows={2}
            maxLength={240}
            placeholder={tr('Где они встретились и что происходит?')}
            onChange={(e) => {
              report('')
              setScene({ ...scene, setting: e.target.value.replace(/\n/g, ' ') })
            }}
          />
        </label>
        <div className="scene-heading">
          <div className="scene-count">
            <span>
              {tr('Собеседники')}　{people.length} / 4
            </span>
            {people.length < 4 && (
              <button
                type="button"
                className="scene-add"
                onClick={() => {
                  update([...people, { name: '', role: '' }])
                  focus(people.length)
                }}
              >
                ＋ {tr('Добавить собеседника')}
              </button>
            )}
          </div>
          <div className="scene-model">
            <span>
              {tr('По очереди · одна модель')} {model && ' · ' + model}
            </span>
            <button
              type="button"
              aria-pressed={thinking}
              onClick={() => enable(!thinking)}
              title={tr('Запросить размышления для следующих реплик. Генерация может занять больше времени.')}
            >
              {tr('Размышления')} {thinking ? '●' : '○'}
            </button>
          </div>
        </div>
        {people.map((person, i) => {
          function edit(field: keyof typeof person, value: string) {
            update(people.map((p, j) => (j === i ? { ...p, [field]: value.replace(/\n/g, ' ') } : p)))
          }
          return (
            <fieldset
              key={i}
              style={{ '--voice': palette[i] } as CSSProperties}
              aria-label={tr('Собеседник') + ' ' + (i + 1)}
            >
              <div className="scene-number">0{i + 1}</div>
              <label className="scene-name">
                <span>{tr('Имя')}</span>
                <input
                  maxLength={24}
                  required
                  value={person.name}
                  placeholder={tr('Как зовут?')}
                  onChange={(e) => edit('name', e.target.value)}
                />
              </label>
              <label className="scene-role">
                <span>{tr('Роль и характер')}</span>
                <textarea
                  maxLength={120}
                  rows={2}
                  required
                  value={person.role}
                  placeholder={tr('Кто это и как говорит?')}
                  onChange={(e) => edit('role', e.target.value)}
                />
              </label>
              <label className="scene-goal">
                <span>{tr('Личная цель')}</span>
                <textarea
                  maxLength={120}
                  rows={2}
                  value={person.goal ?? ''}
                  placeholder={tr('Чего хочет добиться?')}
                  onChange={(e) => edit('goal', e.target.value)}
                />
              </label>
              <div className="scene-row-tools">
                {i > 0 && (
                  <button
                    type="button"
                    title={tr('Поднять выше')}
                    aria-label={tr('Поднять выше')}
                    onClick={() => {
                      const next = people.slice()
                      next.splice(i - 1, 2, person, people[i - 1])
                      update(next)
                      focus(i - 1)
                    }}
                  >
                    ↑
                  </button>
                )}
                {people.length > 2 && (
                  <button
                    type="button"
                    title={tr('Убрать собеседника')}
                    aria-label={tr('Убрать собеседника')}
                    onClick={() => update(people.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                )}
              </div>
            </fieldset>
          )
        })}
      </div>
      <div className="scene-footer">
        <div role="status">
          {issue ||
            (cancel
              ? tr('Новый запуск заменит текущий разговор.')
              : tr('Цель видит только тот, чей сейчас ход. В разговор можно вмешаться.'))}
        </div>
        {cancel && (
          <button type="button" onClick={cancel}>
            {tr('Вернуться')}
          </button>
        )}
        <button className="scene-run" disabled={!subject.trim() || !!issue || loading}>
          {cancel ? tr('Начать заново') : tr('Начать')} <span aria-hidden>→</span>
        </button>
      </div>
    </form>
  )
}
