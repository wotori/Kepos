import { useState } from 'react'
import type { Companion, Config, Traits } from '../../api/companion'
import { tr } from '../../i18n'
import { drives, traits } from '../behavior'

const axes = Object.keys(traits) as (keyof Traits)[]

// The outline is stable for an individual. Length, spread and curvature respond
// to changing traits. The animation never advances simulated time.
export function Bloom({ id, values }: { id: string; values: Traits }) {
  const seed = Array.from(id).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0)
  const count = 8 + (seed % 7)
  const spread = 12 + values.empathy * 0.26
  const turn = 8 + values.curiosity * 0.52
  const radius = 44 + values.resolve * 0.28
  return (
    <svg className="cp-bloom" viewBox="-96 -96 192 192" fill="none" stroke="currentColor" aria-hidden="true">
      <circle r="82" strokeDasharray="1 4" opacity=".45" />
      <circle r="78" opacity=".12" />
      <path d="M-89 0h14M75 0h14M0 -89v14M0 75v14" opacity=".45" />
      <g className="cp-crown">
        {Array.from({ length: count }, (_, n) => (
          <g key={n} transform={`rotate(${(n * 360) / count})`}>
            <path
              d={`M0 -10 C${spread} -22 ${turn} -42 0 -${radius} Q${turn} -40 0 -10Z`}
              fill="currentColor"
              fillOpacity=".06"
              strokeWidth=".85"
            />
            <path d={`M0 0 Q${-spread} -16 0 -${radius}`} opacity=".42" strokeWidth=".65" />
            <circle cy={-radius - 3} r="1.25" fill="currentColor" stroke="none" />
          </g>
        ))}
        <circle cy="-82" r="2.6" fill="var(--tangent)" stroke="none" />
      </g>
      <circle r="10" fill="var(--panel)" />
      <circle r="4" fill="var(--tangent)" stroke="none" />
    </svg>
  )
}

export function Profile({ person }: { person: Companion }) {
  const { config, trust, stress } = person
  return (
    <div className="cp-profile">
      <Bloom id={person.id} values={person.traits} />
      <div className="cp-identity">
        <h4>{config.name}</h4>
        <p>{config.role}</p>
        <small>
          {tr(drives[config.drive])} · {config.goal}
        </small>
      </div>
      <div className="cp-traits">
        {axes.map((key) => (
          <div key={key}>
            {tr(traits[key])}
            <span>
              <i style={{ width: person.traits[key] + '%' }} />
              <b style={{ left: config.base[key] + '%' }} />
            </span>
            <code>{person.traits[key]}</code>
          </div>
        ))}
        <small>{tr('Чёрточки показывают исходные значения.')}</small>
      </div>
      <div className="cp-feelings">
        <span>
          {tr('Доверие')} <strong>{trust}</strong>
        </span>
        <span>
          {tr('Напряжение')} <strong>{stress}</strong>
        </span>
      </div>
    </div>
  )
}

type EditProps = {
  person: Companion
  busy: boolean
  cancel: () => void
  save: (config: Config) => void
}

export function Tune({ person, busy, cancel, save }: EditProps) {
  const [form, set] = useState(person.config)
  const reset = axes.some((key) => person.config.base[key] !== form.base[key])
  return (
    <form
      className="cp-tune"
      onSubmit={(event) => {
        event.preventDefault()
        save({ ...form, name: form.name.trim(), role: form.role.trim(), goal: form.goal.trim() })
      }}
    >
      <h3>{tr('Характер спутника')}</h3>
      {(
        [
          ['name', 'Имя спутника'],
          ['role', 'Роль'],
          ['goal', 'Цель'],
        ] as const
      ).map(([field, label]) => (
        <label key={field}>
          {tr(label)}
          <input
            required
            type="text"
            maxLength={field === 'name' ? 24 : 120}
            disabled={busy}
            value={form[field]}
            onChange={(e) => set({ ...form, [field]: e.target.value })}
          />
        </label>
      ))}
      <label>
        {tr('Мотив')}
        <select
          disabled={busy}
          value={form.drive}
          onChange={(e) => set({ ...form, drive: e.target.value as Config['drive'] })}
        >
          {Object.entries(drives).map(([key, title]) => (
            <option key={key} value={key}>
              {tr(title)}
            </option>
          ))}
        </select>
      </label>
      <div className="cp-settings">
        <Bloom id={person.id} values={form.base} />
        <div>
          {([...axes, 'plasticity'] as const).map((key) => {
            const value = key === 'plasticity' ? form.plasticity : form.base[key]
            const label = key === 'plasticity' ? tr('Пластичность') : tr(traits[key])
            return (
              <label key={key}>
                <span>
                  {label} <code>{value}</code>
                </span>
                <input
                  aria-label={label}
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={value}
                  disabled={busy}
                  onChange={(e) => {
                    const n = e.target.valueAsNumber
                    set(
                      key === 'plasticity'
                        ? { ...form, plasticity: n }
                        : { ...form, base: { ...form.base, [key]: n } },
                    )
                  }}
                />
              </label>
            )
          })}
        </div>
      </div>
      <p>
        {tr(
          'Черты могут отклониться от исходных на 20 пунктов. При нулевой пластичности они перестают меняться.',
        )}
      </p>
      {reset && <p role="status">{tr('Новые исходные значения заменят все три текущие черты.')}</p>}
      <div className="sg-actions">
        <button
          className="sg-primary"
          disabled={busy || !form.name.trim() || !form.role.trim() || !form.goal.trim()}
        >
          {tr('Применить')}
        </button>
        <button type="button" disabled={busy} onClick={cancel}>
          {tr('Отмена')}
        </button>
      </div>
    </form>
  )
}
