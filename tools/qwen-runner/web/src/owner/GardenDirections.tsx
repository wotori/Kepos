import { useState } from 'react'
import { createPortal } from 'react-dom'
import { purposes, subjects } from '../../../kepos/directions.mjs'
import { Modal } from '../components/Modal'
import { describe } from '../api/transport'
import type { Directions, OwnerApi, Summary } from '../api/owner'
import { assigned, fold } from './directions'
import { counts, type Library } from './LibraryFilter'
import './garden-directions.css'

export function directionTitle(chat: Summary) {
  const { goals, areas } = assigned(chat)
  return [...goals, ...areas].join(' · ') || 'Без направлений'
}

export function DirectionOverview({
  library,
  scope,
  changed,
}: {
  library: Library
  scope: Set<Summary>
  changed: () => void
}) {
  return (
    <aside className="directions" aria-label="Направления сада">
      {library.axes.map(({ title, items }) => (
        <section key={title}>
          <h3>
            {title}
            <small>Деревья / Вопросы</small>
          </h3>
          {items.map((item) => {
            const { trees, questions } = counts(item, library.selected, scope)
            const active = library.selected.includes(item)
            return (
              <button
                key={item.key}
                aria-pressed={active}
                disabled={!active && !trees}
                title={item.label + ' · деревьев ' + trees + ' · вопросов в них ' + questions}
                onClick={() => {
                  changed()
                  if (active) library.remove(item.key)
                  else library.choose(item.key)
                }}
              >
                <span className={item.parent ? 'subarea' : undefined}>{item.label}</span>
                <b>{trees}</b>
                <small>{questions}</small>
                <i style={{ width: (100 * trees) / Math.max(scope.size, 1) + '%' }} />
              </button>
            )
          })}
        </section>
      ))}
      <p>Одно дерево может входить в несколько групп. Считаются все вопросы дерева.</p>
    </aside>
  )
}

function toggle(values: string[], label: string) {
  return values.includes(label) ? values.filter((value) => value !== label) : [...values, label]
}

export function DirectionEditor({
  chat,
  chats,
  api,
  refresh,
  close,
}: {
  chat: Summary
  chats: Summary[]
  api: OwnerApi
  refresh: () => Promise<void>
  close: () => void
}) {
  const [values, set] = useState(() => assigned(chat))
  const [custom, type] = useState('')
  const [busy, saving] = useState(false)
  const [error, report] = useState('')
  const names = new Map<string, string>()
  for (const { name } of subjects) names.set(fold(name), name)
  for (const c of chats) for (const area of c.directions?.areas ?? []) names.set(fold(area), area)
  for (const name of values.areas) names.set(fold(name), name)
  const manual = chat.directions?.manual
  async function save(value: Directions | null) {
    saving(true)
    try {
      await api.call('/directions', { id: chat.id, value })
      await refresh()
      close()
    } catch (cause) {
      report(describe(cause))
      saving(false)
    }
  }
  function submit() {
    const area = custom.trim().replace(/\s+/gu, ' ')
    if (fold(area) === 'без области') return report('Выберите другое название области.')
    const areas = new Set(values.areas)
    if (area) areas.add(names.get(fold(area)) ?? area)
    if (areas.size > 32) return report('Выберите до 32 областей.')
    void save({ ...values, areas: [...areas] })
  }
  function choices(title: string, field: keyof Directions, options: string[]) {
    return (
      <section aria-label={title}>
        <h3>{title}</h3>
        {options.map((label) => (
          <button
            type="button"
            key={label}
            aria-pressed={values[field].includes(label)}
            onClick={() => set({ ...values, [field]: toggle(values[field], label) })}
          >
            {label}
          </button>
        ))}
      </section>
    )
  }
  return createPortal(
    <Modal
      id="editDirections"
      title="Направления дерева"
      close={() => {
        if (!busy) close()
      }}
    >
      <p>{chat.label}</p>
      <small>
        {manual ? 'Размечено вручную.' : 'Автоподбор по вопросам, названиям и темам.'} После сохранения выбор
        закрепится за этим деревом.
      </small>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy) submit()
        }}
      >
        {choices('Занятия', 'goals', purposes)}
        {choices('Области', 'areas', [...names.values()])}
        <input
          aria-label="Своя область"
          placeholder="Своя область"
          value={custom}
          onChange={(e) => type(e.target.value)}
          maxLength={48}
        />
        {error && <p role="alert">{error}</p>}
        <div className="row">
          {manual && (
            <button type="button" disabled={busy} onClick={() => void save(null)}>
              Вернуть автоопределение
            </button>
          )}
          <button className="primary" disabled={busy}>
            Сохранить
          </button>
        </div>
      </form>
    </Modal>,
    document.body,
  )
}
