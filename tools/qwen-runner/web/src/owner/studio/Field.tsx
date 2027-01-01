import { useRef, useState, useEffect } from 'react'
import { avatars, type Actor, type World } from '../../api/field'
import type { Model } from '../../api/owner'
import { Lighting, useLab, looks } from './Lab'
import { tr } from '../../i18n'
import { actions, drives, traits } from '../behavior'
import { downloadGraph } from './graph'
import { Tune } from './CompanionProfile'
import { FieldStage } from './FieldStage'
import { useField, type Session } from './useField'
import './field.css'
import { LifeDock, LifeNav, LifePanel } from './Life'
import { recordingFrame, useLife } from './LifeSession'
import { Mind } from './Mind'
import { LiveVisit, Path } from './LiveVisit'

type Control = ReturnType<typeof useField>

function Add({ field, close }: { field: Control; close: () => void }) {
  const [name, type] = useState('')
  const available = field.data!.companions.filter((c) => !field.world!.actors.some((a) => a.id === c.id))
  function place(id: string, name?: string) {
    void field.place(id, name).then((ok) => {
      if (ok) close()
    })
  }
  return (
    <>
      <h3>{tr('Добавить на поле')}</h3>
      {available.length > 0 && (
        <div className="sf-list">
          {available.map((c) => (
            <button key={c.id} onClick={() => place(c.id)}>
              {c.name}
              <span>＋</span>
            </button>
          ))}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim()) place('', name.trim())
        }}
      >
        <label>
          {tr('Имя спутника')}
          <input
            maxLength={24}
            value={name}
            onChange={(e) => type(e.target.value)}
            autoComplete="off"
            autoFocus
          />
        </label>
        <button className="sg-primary" disabled={!name.trim()}>
          {tr('Создать спутника')}
        </button>
      </form>
      <p>{tr('Новый спутник останется в каталоге, даже если убрать его с поля.')}</p>
      <button onClick={close}>{tr('Отмена')}</button>
    </>
  )
}

function Settings({
  actor,
  world,
  field,
  close,
}: {
  actor: Actor
  world: World
  field: Control
  close: () => void
}) {
  const [draft, set] = useState({
    about: actor.about,
    title: world.title,
    radius: world.radius,
    avatar: actor.avatar,
  })
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        const { about, avatar, radius, title } = draft
        void field.edit({ about: about.trim(), avatar }, { radius, title: title.trim() }).then((ok) => {
          if (ok) close()
        })
      }}
    >
      <h3>{field.names.get(actor.id)}</h3>
      <label>
        {tr('Облик')}
        <select
          value={draft.avatar}
          onChange={(e) => set({ ...draft, avatar: e.target.value as Actor['avatar'] })}
        >
          {avatars.map((a) => (
            <option key={a} value={a}>
              {tr(looks[a])}
            </option>
          ))}
        </select>
      </label>
      <label>
        {tr('Публичное описание')}
        <input
          value={draft.about}
          maxLength={120}
          onChange={(e) => set({ ...draft, about: e.target.value })}
        />
      </label>
      <p>{tr('Описание увидят все, кто рядом. Оно попадёт в файл карты.')}</p>
      <label>
        {tr('Название карты')}
        <input
          value={draft.title}
          required
          maxLength={80}
          onChange={(e) => set({ ...draft, title: e.target.value })}
        />
      </label>
      <label>
        {tr('Радиус видимости, м')}
        <input
          type="number"
          step="any"
          min={1}
          max={100}
          value={draft.radius || ''}
          required
          onChange={(e) => set({ ...draft, radius: e.target.valueAsNumber })}
        />
      </label>
      <div className="sg-actions">
        <button className="sg-primary" disabled={!draft.title.trim()}>
          {tr('Применить')}
        </button>
        <button type="button" onClick={close}>
          {tr('Отмена')}
        </button>
      </div>
    </form>
  )
}

function Sight({ field: f }: { field: Control }) {
  const nearby = f.scene!.perception.nearby
  return (
    <section className="sf-sight">
      <h3>
        {tr('В поле зрения')} · {f.world!.radius} {tr('м')}
      </h3>
      {!nearby.length && <p>{tr('Никого рядом')}</p>}
      {nearby.map((a) => (
        <div key={a.id}>
          <button onClick={() => f.select(a.id)}>
            {f.names.get(a.id)}{' '}
            <code>
              {a.distance.toFixed(1)} {tr('м')}
            </code>
          </button>
          {a.about && <p>{a.about}</p>}
          {a.traits && a.drive && (
            <div className="sf-private">
              <strong>
                {a.role} · {tr(drives[a.drive])}
              </strong>
              <p>{a.goal}</p>
              {Object.entries(a.traits).map(([k, v]) => (
                <small key={k}>
                  {tr(traits[k as keyof typeof traits])} {v}{' '}
                </small>
              ))}
            </div>
          )}
        </div>
      ))}
      <label className="sf-debug">
        <input type="checkbox" checked={f.debug} onChange={(e) => void f.changeDebug(e.target.checked)} />
        {tr('Отладка · видеть характер соседей')}
      </label>
      <small>
        {f.debug
          ? tr('Агенты видят цели и черты соседей. Шаги не меняют характер.')
          : tr('Видны только публичные сведения. Шаги влияют на характер спутника.')}
      </small>
    </section>
  )
}

function Play({ field: f, models, model }: { field: Control; models: Model[]; model: string }) {
  const { bindings } = useLab()
  const cloud = f.model === 'personal' && f.world!.actors.some((a) => bindings.get(a.id)?.external)
  const [text, type] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const eligible = models.filter((m) => !m.load)
  useEffect(() => {
    if (end.current) end.current.scrollTop = end.current.scrollHeight
  }, [f.lines])
  return (
    <section className="sf-play">
      <h3>{tr('Жизнь на поле')}</h3>
      <select
        aria-label={tr('Управление спутниками')}
        value={f.model}
        onChange={(e) => f.choose(e.target.value)}
      >
        <option value="">{tr('Правила · без модели')}</option>
        {!!bindings.size && <option value="personal">{tr('По персонажам')}</option>}
        {eligible.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
            {m.id === model ? ' · ' + tr('В чате') : ''}
          </option>
        ))}
      </select>
      {f.model === 'personal' && (
        <small>
          {f
            .world!.actors.filter((a) => a.id !== 'human')
            .map((a) => f.names.get(a.id) + ' · ' + (bindings.get(a.id)?.model ?? tr('Правила · без модели')))
            .join(' / ')}
        </small>
      )}
      {cloud && (
        <small>
          {f.debug
            ? tr('Отключите отладку для использования внешней модели.')
            : tr('Включён OpenRouter. До шести платных вызовов за цикл.')}
        </small>
      )}
      <div className="sg-actions">
        <button
          className="sg-primary"
          disabled={f.selected === 'human' || (cloud && f.debug)}
          onClick={() => void f.step(f.selected)}
        >
          {tr('Сделать ход')}
        </button>
        <button disabled={cloud && f.debug} onClick={() => f.play(6)}>
          ▶ {tr('6 ходов по очереди')}
        </button>
      </div>
      {f.scene?.event && (
        <small>
          {tr(actions[f.scene.event.action])}
          {f.scene.event.target ? ' → ' + f.names.get(f.scene.event.target) : ''}
        </small>
      )}
      {f.lines.length > 0 && (
        <div className="sf-log" ref={end} role="log">
          {f.lines.map((l, i) => (
            <p key={i}>
              <strong>{f.names.get(l.actor)}</strong> {l.text}
              {l.model && (
                <small>
                  {[l.harness, l.model === 'rules' ? tr('Правила · без модели') : l.model]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              )}
            </p>
          ))}
        </div>
      )}
      {!!f.scene?.trace?.length && <Path visits={f.scene.trace} model={f.scene.modelUsed} />}
      {!!f.lines.length && (
        <button
          onClick={() => {
            if (confirm(tr('Скачать последние 30 реплик с именами, моделями и названиями харнесов?')))
              downloadGraph(
                {
                  format: 'kepos.encounter/1',
                  title: f.world!.title,
                  debug: f.debug,
                  lines: f.lines.map(({ actor, text, gesture, model, harness }) => ({
                    name: f.names.get(actor),
                    text,
                    gesture,
                    model,
                    harness,
                  })),
                },
                'kepos.encounter.json',
              )
          }}
        >
          {tr('Скачать диалог')}
        </button>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          f.say(text)
          type('')
        }}
      >
        <input
          aria-label={tr('Сказать вслух')}
          placeholder={tr('Сказать вслух')}
          maxLength={560}
          value={text}
          onChange={(e) => type(e.target.value)}
        />
        <button disabled={!text.trim()} aria-label={tr('Сказать')}>
          ↑
        </button>
      </form>
      <small>{tr('Соседи услышат вас на своём ходу.')}</small>
    </section>
  )
}

export function Field(props: Session & { models: Model[]; model: string; profile: () => void }) {
  const { dark, visit } = useLab()
  const f = useField(props)
  const { world, actor, data } = f
  const life = useLife(props.api)
  const recording = recordingFrame(life, f.frame.focus)
  const manual = life.mode === 'manual'
  const inUse =
    (life.ongoing?.status === 'running' || !!life.ongoing?.acting) &&
    world?.actors.some((a) => a.id !== 'human' && Object.hasOwn(life.ongoing!.names, a.id))

  const [panel, show] = useState<'main' | 'add' | 'settings' | 'tune'>('main')
  const close = () => show('main')
  const file = useRef<HTMLInputElement>(null)
  const side = useRef<HTMLElement>(null)
  const blocked = f.busy || !!f.remaining || life.pending
  const intervene = useRef(false)
  useEffect(() => {
    if (!blocked && intervene.current) {
      intervene.current = false
      side.current?.querySelector<HTMLInputElement>('.sf-play input')?.focus()
    }
  }, [blocked])
  useEffect(() => {
    side.current?.scrollTo(0, 0)
  }, [panel, life.mode, life.id, life.branching])
  useEffect(() => {
    if (inUse) show('main')
  }, [inUse])
  if (!world || !actor || !data)
    return (
      <div className="sg-empty">
        {f.error || tr('Загрузка…')}
        {f.error && <button onClick={() => void f.reset()}>{tr('Повторить')}</button>}
      </div>
    )
  const person = data.companion
  const main = panel === 'main'
  const guard = manual && main && !blocked && !inUse
  return (
    <div className="sf-shell" data-night={dark} data-life={life.mode}>
      <div className="sf-space">
        <FieldStage
          frame={recording ?? f.frame}
          select={(id) => {
            if (guard) f.select(id)
          }}
          move={(x, z) => {
            if (guard) f.move(x, z)
          }}
        />
        <div className="sf-top">
          <span>
            <i />
            {life.event?.world.title ?? world.title}
          </span>
          <div className="sf-light">
            <Lighting />
            <button onClick={f.focusOn}>{tr('В центр')} ◎</button>
          </div>
        </div>
        {manual ? (
          <div className="sf-dock">
            <select
              aria-label={tr('На поле')}
              value={f.selected}
              disabled={!guard}
              onChange={(e) => f.select(e.target.value)}
            >
              {world.actors.map((a) => (
                <option key={a.id} value={a.id}>
                  {f.names.get(a.id)}
                </option>
              ))}
            </select>
            <button disabled={!guard} onClick={() => f.gesture('wave')}>
              {tr('Помахать')}
            </button>
            <button disabled={!guard} onClick={() => f.gesture('nod')}>
              {tr('Кивнуть')}
            </button>
          </div>
        ) : (
          <LifeDock life={life} />
        )}
      </div>
      <aside ref={side}>
        {main && (
          <LifeNav
            life={life}
            disabled={blocked}
            manual={() => {
              if (!manual) {
                life.go('manual')
                f.select(f.selected)
              }
            }}
          />
        )}
        {!manual ? (
          <LifePanel life={life} field={f} api={props.api} available={props.models} />
        ) : (
          <>
            {f.error && (
              <div className="sf-error" role="alert">
                {f.error}{' '}
                <button
                  onClick={() => {
                    close()
                    f.select(f.selected)
                  }}
                >
                  {tr('Обновить данные')}
                </button>
              </div>
            )}
            {!!data.unavailable && (
              <small>
                {tr('Недоступные базы спутников пропущены')} · {data.unavailable}
              </small>
            )}
            {!!f.remaining && (
              <div className="sf-live" role="status">
                {f.acting ? f.names.get(f.acting) : tr('Ход')} · {7 - f.remaining} / 6
                <button
                  onClick={() => {
                    intervene.current = true
                    f.stop()
                  }}
                >
                  {tr('Вмешаться')}
                </button>
                <button onClick={f.stop}>{tr('Стоп')}</button>
              </div>
            )}
            {f.busy && !f.remaining && (
              <div className="sf-busy" role="status">
                {f.acting && f.names.get(f.acting) + ' · '}
                {tr('Выполняю…')}
              </div>
            )}
            {f.acting && <LiveVisit id={f.acting} api={props.api} />}
            <fieldset disabled={blocked || inUse}>
              {panel === 'add' ? (
                <Add field={f} close={close} />
              ) : panel === 'settings' ? (
                <Settings actor={actor} world={world} field={f} close={close} />
              ) : panel === 'tune' && person ? (
                <Tune
                  person={person}
                  busy={blocked}
                  cancel={close}
                  save={(config) => {
                    void f.tune(config).then((ok) => {
                      if (ok) close()
                    })
                  }}
                />
              ) : (
                <>
                  <div className="sf-row">
                    <h3>
                      {tr('Участники')} · {world.actors.length}/8
                    </h3>
                    <button
                      className="sg-primary"
                      disabled={world.actors.length >= 8}
                      onClick={() => show('add')}
                    >
                      ＋ {tr('Добавить')}
                    </button>
                  </div>
                  <div className="sf-cast">
                    {world.actors.map((a) => (
                      <button key={a.id} aria-pressed={a.id === actor.id} onClick={() => f.select(a.id)}>
                        <i data-look={a.avatar} />
                        {f.names.get(a.id)}
                      </button>
                    ))}
                  </div>
                  <section className="sf-who">
                    <code>
                      {tr(looks[actor.avatar])} · x {actor.x.toFixed(1)} / z {actor.z.toFixed(1)}
                    </code>
                    <h4>{f.names.get(actor.id)}</h4>
                    {person && (
                      <button
                        onClick={() => {
                          visit(actor.id)
                          props.profile()
                        }}
                      >
                        {tr('Харнес')} · {person.harness?.name ?? tr('Базовое поведение')} ↗
                      </button>
                    )}
                    {actor.about && <p>{actor.about}</p>}
                    {person ? (
                      <p>
                        {person.config.role} · {person.config.goal}
                      </p>
                    ) : (
                      world.actors.length === 1 && (
                        <p>
                          {tr(
                            'Добавьте спутника из каталога или создайте нового. Выберите его на поле, чтобы дать ему ход.',
                          )}
                        </p>
                      )
                    )}
                    <div className="sg-actions">
                      {person && <button onClick={() => show('tune')}>{tr('Характер')}</button>}
                      <button onClick={() => show('settings')}>{tr('Облик и карта')}</button>
                      {person && <button onClick={() => void f.remove()}>{tr('Убрать с поля')}</button>}
                    </div>
                  </section>
                  {person && (
                    <details className="lf-mind">
                      <summary>
                        {tr('Настроение')} · {person.mind.mood} · {tr('Отношения')}
                      </summary>
                      <Mind key={person.id} person={person} />
                    </details>
                  )}
                  {world.actors.length > 1 && <Play field={f} model={props.model} models={props.models} />}
                  <Sight field={f} />
                  <section className="sf-files">
                    <div className="sg-actions">
                      <button onClick={() => downloadGraph(world, 'kepos.world.json')}>
                        {tr('Скачать карту')}
                      </button>
                      <button onClick={() => file.current?.click()}>{tr('Открыть карту')}</button>
                      <input
                        hidden
                        ref={file}
                        type="file"
                        accept=".json,application/json"
                        onChange={(e) => {
                          const map = e.target.files?.[0]
                          e.target.value = ''
                          if (map) void f.load(map)
                        }}
                      />
                    </div>
                    <small>
                      {tr(
                        'Карта живёт до закрытия Студии. JSON хранит расстановку и описания без памяти и реплик.',
                      )}
                    </small>
                  </section>
                </>
              )}
            </fieldset>
          </>
        )}
      </aside>
    </div>
  )
}
