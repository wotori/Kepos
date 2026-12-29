import { tr } from '../i18n'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { purposes, subjects } from '../../../client/directions.mjs'
import { Modal } from '../components/Modal'
import { describe } from '../api/transport'
import type { Directions, OwnerApi, Summary } from '../api/owner'
import { assigned, fold, directionLabel } from './directions'
import { counts, type Library } from './LibraryFilter'
import './garden-directions.css'

export function directionTitle(chat: Summary) {
  const { goals, areas } = assigned(chat)
  return [...goals, ...areas].map(directionLabel).join(' · ') || tr('Без направлений')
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
    <aside className="directions" aria-label={tr('Направления сада')}>
      {library.axes.map(({ title, items }) => (
        <section key={title}>
          <h3>
            {title}
            <small>{tr('Деревья / Вопросы')}</small>
          </h3>
          {items.map((item) => {
            const { trees, questions } = counts(item, library.selected, scope)
            const active = library.selected.includes(item)
            return (
              <button
                key={item.key}
                aria-pressed={active}
                disabled={!active && !trees}
                title={
                  item.label +
                  ' ' +
                  tr('· деревьев') +
                  ' ' +
                  trees +
                  ' ' +
                  tr('· вопросов в них') +
                  ' ' +
                  questions
                }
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
      <p>{tr('Одно дерево может входить в несколько групп. Считаются все вопросы дерева.')}</p>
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
    if (fold(area) === 'без области' || area === '未分类')
      return report(tr('Выберите другое название области.'))
    const areas = new Set(values.areas)
    if (area) areas.add(names.get(fold(area)) ?? area)
    if (areas.size > 32) return report(tr('Выберите до 32 областей.'))
    void save({ ...values, areas: [...areas] })
  }
  function choices(title: string, field: keyof Directions, options: string[]) {
    return (
      <section aria-label={title}>
        <h3>{title}</h3>
        {options.map((label) => (
          <button
            type="button"
            key={directionLabel(label)}
            aria-pressed={values[field].includes(label)}
            onClick={() => set({ ...values, [field]: toggle(values[field], label) })}
          >
            {directionLabel(label)}
          </button>
        ))}
      </section>
    )
  }
  return createPortal(
    <Modal
      id="editDirections"
      title={tr('Направления дерева')}
      close={() => {
        if (!busy) close()
      }}
    >
      <p>{chat.label}</p>
      <small>
        {manual ? tr('Размечено вручную.') : tr('Автоподбор по вопросам, названиям и темам.')}
        {' ' + tr('После сохранения выбор закрепится за этим деревом.')}
      </small>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy) submit()
        }}
      >
        {choices(tr('Занятия'), 'goals', purposes)}
        {choices(tr('Области'), 'areas', [...names.values()])}
        <input
          aria-label={tr('Своя область')}
          placeholder={tr('Своя область')}
          value={custom}
          onChange={(e) => type(e.target.value)}
          maxLength={48}
        />
        {error && <p role="alert">{error}</p>}
        <div className="row">
          {manual && (
            <button type="button" disabled={busy} onClick={() => void save(null)}>
              {tr('Вернуть автоопределение')}
            </button>
          )}
          <button className="primary" disabled={busy}>
            {tr('Сохранить')}
          </button>
        </div>
      </form>
    </Modal>,
    document.body,
  )
}
