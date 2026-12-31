import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { tr } from '../i18n'
import { CharacterLab } from './CharacterLab'
import type { DialogueScene, OwnerApi } from '../api/owner'
import {
  blankDraft,
  castSizes,
  cleanScene,
  downloadScene,
  isPresetTopic,
  matchScene,
  opening,
  original,
  parseScene,
  resizeCast,
  scenarios,
  styles,
  sceneIssue,
  validTopic,
  type SceneDraft,
} from './dialogueScene'
import './dialogue-studio.css'

export const palette = ['#93e7bd', '#96ccff', '#ffc072', '#efabb7', '#cab2ff', '#84dfed']

export type StartDialogue = (topic: string, scene: DialogueScene, thinking: boolean, store: boolean) => void

type Props = {
  api: OwnerApi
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
  api,
  model,
  topic,
  initial,
  initialThinking = false,
  initialStore = true,
  library,
  start,
  cancel,
}: Props) {
  const [lab, showLab] = useState(false)
  const [blank, setBlank] = useState(false)
  const [manual, writeManual] = useState(blankDraft)
  const [preset, writePreset] = useState<SceneDraft>({
    scene: initial ?? (topic.trim() ? original : opening.scene),
    topic: initial || topic.trim() ? topic : opening.topic,
  })
  const draft = blank ? manual : preset
  const write = blank ? writeManual : writePreset
  const { scene, topic: subject } = draft
  const [store, setStore] = useState(initialStore)
  const [thinking, enable] = useState(initialThinking)
  const [error, report] = useState('')
  const [loading, load] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const people = scene.participants
  const data = cleanScene(scene)
  const issue = sceneIssue(data)
  const topicIssue = validTopic(subject) ? undefined : tr('Введите текст вопроса.')
  const ready = !issue && !loading && !topicIssue
  const current = blank ? undefined : matchScene(scene)
  const choices = current?.group.questions
  const alternate =
    current && choices && choices.length > 1 ? choices[(current.index + 1) % choices.length] : undefined
  const custom = !!subject.trim() && !isPresetTopic(subject)

  function choose(next: SceneDraft) {
    writePreset({ ...next, topic: custom && !blank ? subject : next.topic })
    setBlank(false)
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
  }, [scene, subject, lab])

  function update(participants: DialogueScene['participants']) {
    report('')
    write({ ...draft, scene: { ...scene, participants } })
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
      writePreset({ scene: next, topic: custom ? subject : (matchScene(next)?.topic ?? '') })
      setBlank(false)
    } catch {
      report(tr('Не удалось открыть сцену. Нужен JSON до 16 КиБ с 2–4 собеседниками.'))
    } finally {
      load(false)
    }
  }

  if (lab)
    return (
      <CharacterLab
        initial={scene.participants.some((p) => p.behavior) ? scene : undefined}
        question={subject}
        api={api}
        back={() => showLab(false)}
        start={(topic, scene) => start(topic, scene, thinking, store)}
        store={store}
        model={model}
      />
    )
  return (
    <form
      className="scene-studio"
      ref={form}
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) start(subject.trim(), data, thinking, store)
      }}
    >
      <div className="scene-storage">
        <button type="button" className="scene-lab" onClick={() => showLab(true)}>
          <span aria-hidden>◈</span>
          {tr('Персонажи')}
        </button>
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
            <button
              type="button"
              disabled={loading}
              className="scene-blank"
              aria-pressed={blank}
              onClick={() => {
                report('')
                setBlank(!blank)
              }}
            >
              <span aria-hidden>＋</span> {tr('Пустая сцена')}
            </button>
            {current && alternate && (
              <button
                type="button"
                disabled={loading}
                className="scene-next"
                title={custom ? current.topic : alternate.topic}
                onClick={() => (custom ? write({ ...draft, topic: current.topic }) : choose(alternate))}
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
            aria-invalid={!!subject && !!topicIssue}
            required
            maxLength={80}
            placeholder={tr('О чём поспорим?')}
            value={subject}
            onChange={(e) => write({ ...draft, topic: e.target.value.replace(/\n/g, ' ') })}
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
              write({ ...draft, scene: { ...scene, setting: e.target.value.replace(/\n/g, ' ') } })
            }}
          />
        </label>
        <div className="scene-heading">
          <div className="scene-count">
            <span>
              {tr('Собеседники')}
              {!blank && '　' + people.length + ' / 4'}
            </span>
            {blank ? (
              <div className="scene-size" role="group" aria-label={tr('Количество собеседников')}>
                {castSizes.map((count) => (
                  <button
                    key={count}
                    type="button"
                    aria-pressed={people.length === count}
                    onClick={() => {
                      report('')
                      writeManual(resizeCast(manual, count))
                    }}
                  >
                    {count}
                  </button>
                ))}
              </div>
            ) : (
              people.length < 4 && (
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
              )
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
              <div className="scene-identity">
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
                <select
                  aria-label={tr('Манера речи')}
                  value={person.style ?? ''}
                  onChange={(e) => edit('style', e.target.value)}
                >
                  <option value="">{tr('Манера · авто')}</option>
                  {Object.entries(styles).map(([id, name]) => (
                    <option key={id} value={id}>
                      {tr(name)}
                    </option>
                  ))}
                </select>
              </div>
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
            topicIssue ||
            (cancel
              ? tr('Новый запуск заменит текущий разговор.')
              : tr('Цель видит только тот, чей сейчас ход. В разговор можно вмешаться.'))}
        </div>
        {cancel && (
          <button type="button" onClick={cancel}>
            {tr('Вернуться')}
          </button>
        )}
        <button className="scene-run" disabled={!ready}>
          {cancel ? tr('Начать заново') : tr('Начать')} <span aria-hidden>→</span>
        </button>
      </div>
    </form>
  )
}
