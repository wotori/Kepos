import { useEffect, useRef, useState } from 'react'
import { tr } from '../../i18n'
import type { Character } from '../../api/companion'
import { drives, traits } from '../behavior'
import { downloadGraph } from './graph'
import { looks, Portrait, styles, type Send } from './Lab'

const workshop = 'http://127.0.0.1:7195'
type Draft = 'draft' | 'hall'

function Space({ character }: { character: Character }) {
  const [destination, set] = useState<Draft>('draft')
  const [notice, show] = useState('')
  const [waiting, wait] = useState(false)
  const detach = useRef<() => void>(() => {})
  useEffect(() => () => detach.current(), [])
  function connect() {
    const child = window.open(workshop + '/characters.html?room=workshop&from=kepos', '_blank')
    if (!child) return show(tr('Разрешите открыть вкладку Space или скачайте JSON.'))
    wait(true)
    show(tr('Открываю мастерскую…'))
    let sent = false
    const timeout = window.setTimeout(
      () => finish(tr('Нет ответа. Запустите мастерскую на 7195 или скачайте JSON.')),
      20000,
    )
    function finish(message: string) {
      detach.current()
      wait(false)
      show(message)
    }
    function receive(e: MessageEvent) {
      if (e.source !== child || e.origin !== workshop) return
      if (!sent && e.data?.type === 'ekza.workshop.ready/1') {
        sent = true
        child!.postMessage({ type: 'kepos.character/1', character, destination }, workshop)
      } else if (sent && e.data?.type === 'ekza.workshop.received/1') {
        finish(
          e.data.ok === true
            ? tr('Черновик открыт в Space. Подтвердите размещение в мастерской.')
            : tr('Space отклонил шаблон. Проверьте версию.'),
        )
      }
    }
    window.addEventListener('message', receive)
    detach.current = () => {
      window.clearTimeout(timeout)
      window.removeEventListener('message', receive)
    }
  }
  return (
    <div className="lab-space">
      <h4>Ekza Space</h4>
      <div className="sg-actions">
        <select
          aria-label={tr('Назначение')}
          disabled={waiting}
          value={destination}
          onChange={(e) => set(e.target.value as Draft)}
        >
          <option value="draft">{tr('Черновик в мастерской')}</option>
          <option value="hall">Portal Hall</option>
        </select>
        <button disabled={waiting} onClick={connect}>
          {tr('Открыть в Space')} ↗
        </button>
      </div>
      <p role="status">
        {notice || tr('Локальная мастерская на 7195. Для размещения в зале понадобится подтверждение.')}
      </p>
    </div>
  )
}

export function Transfer({
  blueprint,
  send,
  busy,
  imported,
  cancel,
}: {
  blueprint: Character
  send: Send
  busy: boolean
  imported?: boolean
  cancel?: () => void
}) {
  const [name, rename] = useState(imported ? blueprint.config.name : '')
  const [keep, toggle] = useState(false)
  const { traits: grown, ...clean } = blueprint
  const character: Character = keep ? blueprint : clean
  const { config, avatar, style, harness, about } = character
  const levels = character.traits ?? config.base
  return (
    <div className="lab lab-transfer">
      <header>
        <small>{imported ? tr('Импорт') : tr('Перенос')} / kepos.character/1</small>
        <div className="lab-identity">
          <Portrait avatar={avatar} />
          <div>
            <h3>{config.name}</h3>
            <span>
              {tr(looks[avatar])} · {tr(styles[style])} · {tr(drives[config.drive])}
            </span>
          </div>
        </div>
      </header>
      <dl>
        <dt>{tr('Роль')}</dt>
        <dd>{config.role}</dd>
        <dt>{tr('Цель')}</dt>
        <dd>{config.goal}</dd>
        {about && (
          <>
            <dt>{tr('О себе')}</dt>
            <dd>{about}</dd>
          </>
        )}
        <dt>{tr('Харнес')}</dt>
        <dd>
          {harness ? (
            <>
              <strong>{harness.name}</strong> · {harness.instruction}
            </>
          ) : (
            tr('Базовое поведение')
          )}
        </dd>
      </dl>
      {grown && (
        <div className="sg-actions">
          <button aria-pressed={!keep} onClick={() => toggle(false)}>
            {tr('Исходные черты')}
          </button>
          <button aria-pressed={keep} onClick={() => toggle(true)}>
            {tr('Текущие черты')}
          </button>
        </div>
      )}
      <div className="lab-stats">
        {(Object.keys(traits) as (keyof typeof traits)[]).map((k) => (
          <span key={k}>
            {tr(traits[k])} <strong>{levels[k]}</strong>
          </span>
        ))}
        <span>
          {tr('Пластичность')} <strong>{config.plasticity}</strong>
        </span>
      </div>
      <p>
        {tr(
          'Имя, роль, цель, облик, публичное описание, черты и харнес видны получателю. Воспоминания, переписка, отношения, VRM и ключи остаются у вас.',
        )}
      </p>
      <div className="sg-actions">
        <button className="sg-primary" onClick={() => downloadGraph(character, 'kepos.character.json')}>
          {tr('Скачать персонажа')}
        </button>
        {cancel && (
          <button onClick={cancel} disabled={busy}>
            {tr('Отмена')}
          </button>
        )}
      </div>
      <div className="lab-space">
        <h4>{tr('Новая личность')}</h4>
        <div className="sg-actions">
          <input
            aria-label={tr('Новое имя')}
            autoComplete="off"
            placeholder={tr('Новое имя')}
            value={name}
            onChange={(e) => rename(e.target.value)}
            maxLength={24}
          />
          <button
            disabled={busy || !name.trim()}
            onClick={() => void send({ op: 'instantiate', character, name: name.trim(), experience: keep })}
          >
            {imported ? tr('Создать из шаблона') : tr('Создать копию')}
          </button>
        </div>
      </div>
      <Space key={String(keep)} character={character} />
    </div>
  )
}

export function Import({
  send,
  busy,
  open,
}: {
  send: Send
  busy: boolean
  open: (template: Character) => void
}) {
  const file = useRef<HTMLInputElement>(null)
  const [invalid, warn] = useState(false)
  return (
    <>
      <input
        ref={file}
        hidden
        type="file"
        aria-label={tr('Файл персонажа')}
        accept=".json,application/json"
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (!f) return
          warn(false)
          try {
            if (f.size > 32768) throw Error()
            warn(!(await send({ op: 'preview', character: JSON.parse(await f.text()) }, open)))
          } catch {
            warn(true)
          }
        }}
      />
      <button type="button" disabled={busy} onClick={() => file.current?.click()}>
        {tr('Импорт персонажа')}
      </button>
      {invalid && <p role="alert">{tr('Ожидается kepos.character/1 до 32 КБ. Проверьте поля и формат.')}</p>}
    </>
  )
}
