import { useState } from 'react'
import type { LifeEvent, LifeSession, Paid } from '../../api/life'
import type { Model } from '../../api/owner'
import type { World } from '../../api/field'
import { tr } from '../../i18n'
import { useLab, type Connection } from './Lab'
import type { Life } from './LifeSession'

// Bind credentials only at the instant of an explicitly confirmed request.
// The visual draft contains model names, never a copy of the user's tokens.
function paidAccess(models: Record<string, string>, bindings: Map<string, Connection>): Paid | null {
  const external: Record<string, { token: string }> = {}
  for (const [id, model] of Object.entries(models)) {
    if (!model.startsWith('openrouter:')) continue
    const saved = bindings.get(id)
    if (saved?.model !== model || !saved.external?.token) return null
    external[id] = saved.external
  }
  return Object.keys(external).length ? { paid: true, external } : {}
}

function Consent({ calls, consent, set }: { calls: number; consent: boolean; set: (v: boolean) => void }) {
  return (
    <div className="lf-consent">
      <strong>OpenRouter · {tr('До {n} платных вызовов').replace('{n}', String(calls))}</strong>
      <small>
        {tr(
          'Провайдер получит профиль, харнес и доступные реплики. Цена зависит от модели. После закрытия вкладки сервер продолжит работу и сохранит ключ в памяти до паузы или завершения.',
        )}
      </small>
      <label className="sf-debug">
        <input type="checkbox" required checked={consent} onChange={(e) => set(e.target.checked)} />
        {tr('Разрешаю передачу данных и платные вызовы в фоне')}
      </label>
    </div>
  )
}

export function Resume({ run, life }: { run: LifeSession; life: Life }) {
  const { bindings } = useLab()
  const [consent, set] = useState(false)
  const access = paidAccess(run.models, bindings)
  if (!access) return <small>{tr('Заново подключите токен в профиле каждого участника с OpenRouter.')}</small>
  return (
    <>
      {access.paid && <Consent {...{ consent, set }} calls={Math.max(0, run.calls - run.usedCalls)} />}
      <button
        className="sg-primary"
        disabled={life.pending || !!run.acting || (access.paid && !consent)}
        onClick={() => {
          set(false)
          void life.send({ action: 'resume', id: run.id, ...access })
        }}
      >
        {tr('Продолжить эксперимент')}
      </button>
    </>
  )
}

type Caps = Pick<LifeSession, 'interval' | 'turns' | 'minutes' | 'calls'>
type Props = {
  life: Life
  world: World
  names: Map<string, string>
  model: string
  available: Model[]
  debug: boolean
  fork?: { run: LifeSession; event: LifeEvent; cancel: () => void }
}
export function LifeSetup({ life, world, names, model, available, debug, fork }: Props) {
  const { bindings } = useLab()
  const [title, rename] = useState(world.title)
  const [opening, type] = useState('')
  const [consent, agree] = useState(false)
  const [caps, setCaps] = useState<Caps>({
    interval: fork?.run.interval ?? 6,
    turns: fork?.run.turns ?? 12,
    minutes: fork?.run.minutes ?? 10,
    calls: fork?.run.calls || fork?.run.turns || 12,
  })
  const actors = world.actors.filter((a) => a.id !== 'human')
  const local = available.filter((m) => !m.load && /^(ollama:|llama:|llama$)/.test(m.id))
  const [modes, choose] = useState(() => {
    const input: Record<string, string> = {}
    for (const { id } of actors) {
      const current = fork ? fork.run.models[id] : model === 'personal' ? bindings.get(id)?.model : model
      if (current && local.some((m) => m.id === current)) input[id] = current
    }
    return input
  })
  const access = paidAccess(modes, bindings)
  const usingModels = !!Object.keys(modes).length
  if (!actors.length || (debug && !fork))
    return (
      <div className="lf-blank">
        <h4>{tr('Автономная жизнь')}</h4>
        <p>
          {!actors.length
            ? tr('Добавьте спутников на поле, чтобы запустить эксперимент.')
            : tr('Отключите отладку. Автономные ходы меняют характер спутников.')}
        </p>
        <button onClick={() => life.go('manual')}>{tr('К участникам')}</button>
      </div>
    )
  const limits = [
    ['turns', tr('Ходов'), 1, 1000],
    ['interval', tr('Пауза, сек'), 2, 3600],
    ['minutes', tr('Длительность, мин'), 1, 1440],
    ['calls', tr('Вызовов модели'), 1, 1000],
  ] as const
  return (
    <form
      className="lf-setup"
      onSubmit={(e) => {
        e.preventDefault()
        if (life.pending || life.ongoing || !access || (access.paid && !consent)) return
        if (fork) {
          void life.send({
            action: 'fork',
            id: fork.run.id,
            seq: fork.event.seq,
            models: modes,
            ...caps,
            calls: usingModels ? caps.calls : 0,
          })
          return
        }
        agree(false)
        void life.send({
          action: 'start',
          world: { ...world, title: title.trim() },
          models: modes,
          ...caps,
          calls: usingModels ? caps.calls : 0,
          confirm: true,
          opening: opening.trim() || undefined,
          ...access,
        })
      }}
    >
      <fieldset disabled={life.pending}>
        <h3>{fork ? tr('Ветка с события') + ' ' + fork.event.seq : tr('Автономная жизнь')}</h3>
        <p>
          {fork
            ? tr(
                'Копии спутников появятся в каталоге. Ветка начнётся на паузе, без личных цитат и переписки. Исходная запись останется прежней.',
              )
            : tr(
                'После закрытия вкладки спутники продолжат общение на этом компьютере, пока работает Kepos. Ходы меняют характер. Карта и реплики сохраняются в записях.',
              )}
        </p>
        {!fork && (
          <label>
            {tr('Название эксперимента')}
            <input value={title} required maxLength={80} onChange={(e) => rename(e.currentTarget.value)} />
          </label>
        )}
        {!fork && (
          <label>
            {tr('Первая реплика')}
            <input
              placeholder={tr('Необязательно')}
              maxLength={560}
              value={opening}
              onChange={(e) => type(e.target.value)}
            />
          </label>
        )}
        <div className="lf-roles">
          {actors.map(({ id }) => {
            const connection = bindings.get(id)
            return (
              <label key={id}>
                <span>{fork ? fork.run.names[id] : names.get(id)}</span>
                <select
                  value={modes[id] ?? ''}
                  onChange={(e) => {
                    const next = { ...modes }
                    if (e.target.value) next[id] = e.target.value
                    else delete next[id]
                    choose(next)
                    agree(false)
                  }}
                >
                  <option value="">{tr('Правила · без модели')}</option>
                  {local.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                  {!fork && connection?.external && (
                    <option value={connection.model}>{connection.model}</option>
                  )}
                </select>
              </label>
            )
          })}
        </div>
        {!fork && <small>{tr('Для внешней модели сначала подключите OpenRouter в профиле спутника.')}</small>}
        <div className="lf-limits">
          {limits.map(
            ([key, title, min, max]) =>
              (key !== 'calls' || usingModels) && (
                <label key={key}>
                  {title}
                  <input
                    type="number"
                    inputMode="numeric"
                    min={min}
                    max={max}
                    required
                    value={caps[key] || ''}
                    onChange={(e) => {
                      agree(false)
                      setCaps({ ...caps, [key]: e.target.valueAsNumber })
                    }}
                  />
                </label>
              ),
          )}
        </div>
        <small>{tr('Серия завершится при первом исчерпанном лимите.')}</small>
        {access?.paid && <Consent calls={caps.calls || 0} consent={consent} set={agree} />}
        {!access && <small>{tr('Заново подключите токен в профиле каждого участника с OpenRouter.')}</small>}
        <div className="sg-actions">
          <button
            className="sg-primary"
            disabled={!title.trim() || !!life.ongoing || !access || (access.paid && !consent)}
          >
            {fork ? tr('Создать ветку эксперимента') : tr('Запустить в фоне')}
          </button>
          {fork && (
            <button type="button" onClick={fork.cancel}>
              {tr('Отмена')}
            </button>
          )}
        </div>
      </fieldset>
    </form>
  )
}
