import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type {
  Behavior,
  CastEntry,
  Character,
  DialogueScene,
  Interaction,
  OwnerApi,
  VoiceStyle,
} from '../api/owner'
import { describe } from '../api/transport'
import { tr } from '../i18n'
import { cleanScene, downloadScene, sceneIssue, styles, validTopic } from './dialogueScene'
import './character-lab.css'

const drives = { bond: 'Сближение', lead: 'Влияние', learn: 'Познание' } as const
const traits = { empathy: 'Эмпатия', resolve: 'Напор', curiosity: 'Любопытство' } as const
const actions = {
  ask: 'Уточнить',
  help: 'Поддержать',
  press: 'Настоять',
  resist: 'Обозначить границу',
  reconcile: 'Примириться',
} as const
const colors = ['#9de0c4', '#f8b77d', '#a9bdfa', '#efa4cf']
const samples: Character[] = [
  {
    name: 'Мира',
    role: 'Врач полярной станции',
    goal: 'Убедить группу идти за пропавшим радистом',
    style: 'expressive',
    behavior: { drive: 'bond', empathy: 92, resolve: 62, curiosity: 42 },
  },
  {
    name: 'Лев',
    role: 'Начальник экспедиции',
    goal: 'Удержать людей на базе до конца шторма',
    style: 'concise',
    behavior: { drive: 'lead', empathy: 24, resolve: 94, curiosity: 38 },
  },
  {
    name: 'Ника',
    role: 'Инженер связи',
    goal: 'Установить, кто подал сигнал со старого маяка',
    style: 'reflective',
    behavior: { drive: 'learn', empathy: 58, resolve: 66, curiosity: 96 },
  },
]

const empty: Character = {
  name: '',
  role: '',
  goal: '',
  style: 'reflective',
  behavior: { drive: 'learn', empathy: 50, resolve: 50, curiosity: 50 },
}
const color = (i: number) => ({ '--actor': colors[i] ?? '#8a9991' }) as CSSProperties

export function Intent({ event, scene }: { event: Interaction; scene: DialogueScene }) {
  return (
    <div className="lab-intent">
      <strong>
        {tr(actions[event.action])} → {scene.participants[event.target]?.name}
      </strong>
      <span>
        {tr('Доверие')} {event.priorTrust} → {event.trust}
      </span>
      <span>
        {tr('Напряжение')} {event.priorStress} → {event.stress}
      </span>
    </div>
  )
}

function Portrait({ profile }: { profile: Behavior }) {
  const x = (n: number) => 9 + n * 0.26
  return (
    <svg viewBox="-42 -42 84 84" width="70" height="70" role="img" fill="none" stroke="currentColor">
      <title>
        {(Object.keys(traits) as (keyof typeof traits)[])
          .map((k) => tr(traits[k]) + ' ' + profile[k])
          .join(' · ')}
      </title>
      {[12, 24, 36].map((r) => (
        <circle key={r} r={r} opacity=".22" strokeDasharray={r === 36 ? '1 3' : undefined} />
      ))}
      <path d="M0 -36V0L31 18M0 0L-31 18" opacity=".4" />
      <polygon
        points={`0,${-x(profile.empathy)} ${x(profile.resolve) * 0.866},${x(profile.resolve) / 2} ${-x(profile.curiosity) * 0.866},${x(profile.curiosity) / 2}`}
        fill="currentColor"
        fillOpacity=".15"
      />
      <circle r="2" fill="currentColor" />
    </svg>
  )
}

type Props = {
  api: OwnerApi
  back: () => void
  start: (topic: string, scene: DialogueScene) => void
  store: boolean
  model: string
  initial?: DialogueScene
  question: string
}

export function CharacterLab({ api, back, start, store, model, initial, question }: Props) {
  // Negative keys denote templates, including a snapshot from an imported
  // or archived scene. Editing one always creates a separate catalogue entry.
  const [presets] = useState(() =>
    (initial?.participants ?? samples).map((person, i) => ({
      id: -1 - i,
      revision: 0,
      character: {
        ...person,
        style: person.style ?? empty.style,
        goal: person.goal ?? '',
        behavior: person.behavior ?? empty.behavior,
      },
    })),
  )
  const [catalog, setCatalog] = useState<CastEntry[]>([])
  const [cast, setCast] = useState(() => (initial ? presets.map((p) => p.id) : [-1, -2]))
  const [draft, edit] = useState<CastEntry>()
  const [deleting, confirm] = useState(false)
  const [error, report] = useState('')
  const [busy, wait] = useState(true)
  const [control, setControl] = useState(store && initial?.controller === 'model')
  const [topic, subject] = useState(initial ? question : 'Идти ли за радистом, пока не стихла буря?')
  const [setting, locate] = useState(
    initial
      ? (initial.setting ?? '')
      : 'Полярная станция. До темноты час. Ветер усиливается, рация ловит обрывки сигнала.',
  )
  const [steps, setSteps] = useState<Interaction[]>([])
  const [count, seek] = useState(0)
  const [playing, play] = useState(false)
  const active = useRef<AbortController | null>(null)
  const all = [...catalog, ...presets]
  const members = cast.map((id) => all.find((p) => p.id === id)!.character)
  const scene = cleanScene({ participants: members, setting })
  const issue = sceneIssue(scene)
  const current = steps[count - 1]
  function reset() {
    play(false)
    setSteps([])
    seek(0)
  }
  function select(ids: number[]) {
    reset()
    setCast(ids)
    report('')
  }
  function editing(entry?: CastEntry) {
    edit(entry)
    confirm(false)
    play(false)
    report('')
  }
  async function run(task: (signal: AbortSignal) => Promise<void>) {
    const c = new AbortController()
    active.current?.abort()
    active.current = c
    report('')
    wait(true)
    try {
      await task(c.signal)
    } catch (e) {
      if (!c.signal.aborted) report(describe(e))
    } finally {
      if (!c.signal.aborted) wait(false)
    }
  }
  useEffect(() => {
    void run(async (signal) => {
      const data = await api.call('/art/dialogues', { action: 'characters' }, signal)
      if (!('characters' in data)) throw Error(tr('Не удалось получить все данные.'))
      setCatalog(data.characters)
    })
    return () => active.current?.abort()
  }, [api])
  useEffect(() => {
    if (!playing || count >= steps.length) return
    const id = window.setTimeout(() => {
      seek(count + 1)
      if (count + 1 >= steps.length) play(false)
    }, 1800)
    return () => window.clearTimeout(id)
  }, [playing, count, steps])
  function save(entry: CastEntry) {
    const { id, revision, character } = entry
    const one = cleanScene({ participants: [character] })
    const warning = sceneIssue(one)
    if (warning || !character.goal.trim()) {
      report(warning || tr('Укажите личную цель.'))
      return
    }
    void run(async (signal) => {
      const data = await api.call(
        '/art/dialogues',
        {
          action: 'saveCharacter',
          ...(id > 0 && { id, revision }),
          character: { ...character, ...one.participants[0] },
        },
        signal,
      )
      if (!('savedCharacter' in data)) throw Error(tr('Не удалось получить все данные.'))
      const saved = data.savedCharacter
      setCatalog(id > 0 ? catalog.map((p) => (p.id === id ? saved : p)) : [...catalog, saved])
      if (id < 0 && cast.includes(id)) select(cast.map((key) => (key === id ? saved.id : key)))
      else if (id <= 0 && cast.length < 4) select([...cast, saved.id])
      else if (cast.includes(id)) reset()
      editing()
    })
  }
  function remove({ id, revision }: CastEntry) {
    void run(async (signal) => {
      const data = await api.call(
        '/art/dialogues',
        { action: 'deleteCharacter', id, revision, confirm: true },
        signal,
      )
      if (!('removed' in data)) throw Error(tr('Не удалось получить все данные.'))
      select(cast.filter((key) => key !== id))
      setCatalog(catalog.filter((p) => p.id !== id))
      editing()
    })
  }
  function advance(auto: boolean) {
    if (steps.length) {
      if (count === steps.length) seek(1)
      else if (!auto) seek(count + 1)
      play(auto)
      return
    }
    void run(async (signal) => {
      const result = await api.call('/art/dialogues', { action: 'simulate', scene }, signal)
      if (!('simulation' in result)) throw Error(tr('Не удалось получить все данные.'))
      setSteps(result.simulation)
      seek(1)
      play(auto)
    })
  }
  const ready = !busy && !issue && members.length >= 2
  const person = draft?.character
  function patch(changes: Partial<Character>) {
    if (draft) edit({ ...draft, character: { ...draft.character, ...changes } })
  }

  return (
    <section
      className="lab"
      aria-label={tr('Полигон персонажей')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (busy) return
        if (draft) editing()
        else back()
      }}
    >
      <header>
        <button onClick={back}>← {tr('К сценам')}</button>
        <b>{tr('Полигон персонажей')}</b>
        <span>KEPOS / NPC · 01</span>
      </header>
      {error && <div role="alert">{error}</div>}
      <div className="lab-columns">
        <aside>
          <div className="lab-heading">
            {tr('Каталог')} <span>{catalog.length} / 128</span>
          </div>
          <button
            className="lab-new"
            disabled={busy || !!draft}
            onClick={() => editing({ id: 0, revision: 0, character: empty })}
          >
            ＋ {tr('Создать персонажа')}
          </button>
          {all.map(({ id, character }, i) => {
            const index = cast.indexOf(id)
            return (
              <div key={id}>
                {id === -1 && <div className="lab-heading">{tr('Готовые персонажи')}</div>}
                <div className="lab-entry" style={color(index)}>
                  <button
                    aria-pressed={index >= 0}
                    disabled={busy || !!draft || (index < 0 && cast.length === 4)}
                    onClick={() => select(index >= 0 ? cast.filter((key) => key !== id) : [...cast, id])}
                  >
                    <span>{index >= 0 ? '0' + (index + 1) : '＋'}</span>
                    <b>
                      {character.name}
                      <small>{character.role}</small>
                    </b>
                  </button>
                  <button
                    aria-label={tr('Изменить') + ' · ' + character.name}
                    disabled={busy || !!draft}
                    onClick={() => editing(all[i])}
                  >
                    ✎
                  </button>
                </div>
              </div>
            )
          })}
        </aside>
        {draft && person ? (
          <form
            className="lab-editor"
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy && !deleting) save(draft)
            }}
          >
            <div className="lab-heading">
              {draft.id > 0 ? tr('Изменить персонажа') : tr('Новый персонаж')}{' '}
              <button type="button" onClick={() => editing()}>
                {tr('Отмена')}
              </button>
            </div>
            <fieldset disabled={busy}>
              <div className="lab-fields">
                {(['name', 'role', 'goal'] as const).map((key) => (
                  <label key={key}>
                    {tr(({ name: 'Имя', role: 'Роль', goal: 'Личная цель' } as const)[key])}
                    <input
                      autoFocus={key === 'name'}
                      required
                      maxLength={key === 'name' ? 24 : 120}
                      value={person[key]}
                      onChange={(e) => patch({ [key]: e.target.value })}
                    />
                  </label>
                ))}
                <label>
                  {tr('Манера речи')}
                  <select
                    value={person.style}
                    onChange={(e) => patch({ style: e.target.value as VoiceStyle })}
                  >
                    {Object.entries(styles).map(([v, k]) => (
                      <option key={v} value={v}>
                        {tr(k)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {tr('Мотив')}
                  <select
                    value={person.behavior.drive}
                    onChange={(e) =>
                      patch({ behavior: { ...person.behavior, drive: e.target.value as Behavior['drive'] } })
                    }
                  >
                    {Object.entries(drives).map(([v, k]) => (
                      <option key={v} value={v}>
                        {tr(k)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="lab-traits">
                <Portrait profile={person.behavior} />
                <div>
                  {(Object.keys(traits) as (keyof typeof traits)[]).map((key) => (
                    <label key={key}>
                      {tr(traits[key])}
                      <input
                        type="range"
                        min="0"
                        max="100"
                        value={person.behavior[key]}
                        onChange={(e) =>
                          patch({ behavior: { ...person.behavior, [key]: Number(e.target.value) } })
                        }
                      />
                      <output>{person.behavior[key]}</output>
                    </label>
                  ))}
                </div>
              </div>
              <div className="lab-tools">
                {!deleting && (
                  <button className="lab-primary" type="submit">
                    {draft.id < 0 ? tr('Сохранить копию') : tr('Сохранить')}
                  </button>
                )}
                {draft.id > 0 && (
                  <button
                    className="lab-delete"
                    type="button"
                    onClick={() => (deleting ? remove(draft) : confirm(true))}
                  >
                    {deleting ? tr('Подтвердить удаление') : tr('Удалить из каталога')}
                  </button>
                )}
                {deleting && <span>{tr('Старые диалоги останутся в истории.')}</span>}
              </div>
            </fieldset>
          </form>
        ) : (
          <div className="lab-stage">
            <div className="lab-heading">
              {tr('Встреча')} <span>{members.length} / 4</span>
            </div>
            <div className="lab-party">
              {members.map((p, i) => {
                const last = steps
                  .slice(0, count)
                  .reverse()
                  .find((e) => e.target === i)
                return (
                  <div key={cast[i]} style={color(i)} data-active={current?.actor === i}>
                    <Portrait profile={p.behavior} />
                    <b>{p.name}</b>
                    <small>{tr(drives[p.behavior.drive])}</small>
                    <p>{p.goal}</p>
                    <small>
                      {tr('Напряжение')} · {last?.stress ?? 20}
                    </small>
                    <meter min="0" max="100" value={last?.stress ?? 20} />
                  </div>
                )
              })}
            </div>
            {members.length < 2 && <p>{tr('Выберите от 2 до 4 персонажей в каталоге.')}</p>}
            {issue && <p role="alert">{issue}</p>}
            <div className="lab-tools">
              <button
                className="lab-primary"
                disabled={!ready}
                onClick={() => (playing ? play(false) : advance(true))}
              >
                {playing
                  ? 'Ⅱ ' + tr('Пауза')
                  : count === 0
                    ? '▷ ' + tr('Симуляция')
                    : count === steps.length
                      ? '↻ ' + tr('Сначала')
                      : '▷ ' + tr('Продолжить')}
              </button>
              <button disabled={!ready || playing} onClick={() => advance(false)}>
                {tr('Шаг')} →
              </button>
              <button
                disabled={!count}
                onClick={() => {
                  play(false)
                  seek(0)
                }}
              >
                ↺ {tr('Сбросить')}
              </button>
              <span>
                {tr('Ход')} {count} / {steps.length || members.length * 6}
              </span>
            </div>
            <p>
              {tr('Без модели · 6 кругов. Мотив и черты определяют ход. Шкалы показывают реакцию адресата.')}
            </p>
            <div className="lab-log" aria-live="polite">
              {steps
                .slice(Math.max(0, count - 3), count)
                .reverse()
                .map((event, i) => (
                  <div key={count - i} style={color(event.actor)}>
                    <b>
                      {String(count - i).padStart(2, '0')} · {members[event.actor].name}
                    </b>
                    <Intent event={event} scene={scene} />
                  </div>
                ))}
            </div>
            {!!steps.length && (
              <input
                className="lab-seek"
                aria-label={tr('Ход встречи')}
                type="range"
                min="0"
                max={steps.length}
                value={count}
                onChange={(e) => {
                  play(false)
                  seek(Number(e.target.value))
                }}
              />
            )}
            <div className="lab-heading">
              {tr('Диалог с моделью')}{' '}
              <span>{store ? tr('Диалог сохранится в истории.') : tr('Этот диалог не сохранится.')}</span>
            </div>
            <div className="npc-control">
              <button
                type="button"
                aria-pressed={control}
                disabled={!store}
                onClick={() => setControl(!control)}
              >
                <span aria-hidden>{control ? '●' : '○'}</span> {tr('Решения модели')}
              </button>
              <small>
                {!store
                  ? tr('Для памяти персонажей включите сохранение в настройках сцены.')
                  : control
                    ? tr(
                        'Модель выбирает адресата, действие и реплику. Отношения меняются после каждого хода.',
                      )
                    : tr('Симуляция выбирает действия, модель озвучивает их.')}
              </small>
            </div>
            <label>
              {tr('Вопрос сцены')}
              <input maxLength={80} value={topic} onChange={(e) => subject(e.target.value)} />
            </label>
            <label>
              {tr('Обстановка')}
              <textarea maxLength={240} value={setting} onChange={(e) => locate(e.target.value)} />
            </label>
            <div className="lab-tools">
              <button
                disabled={!ready || !model || !validTopic(topic)}
                className="lab-primary"
                onClick={() =>
                  start(topic.trim(), control && store ? { ...scene, controller: 'model' } : scene)
                }
              >
                {tr('Начать диалог')} ↗
              </button>
              <button disabled={!ready} onClick={() => downloadScene(scene)}>
                {tr('Сцена JSON')} ↓
              </button>
              <span>{model || tr('Выберите модель')}</span>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
