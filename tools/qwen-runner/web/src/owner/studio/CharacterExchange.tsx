import { useEffect, useRef, useState } from 'react'
import { tr } from '../../i18n'
import { Experience } from './Mind'
import { SourceLabel } from './SourceLabel'
import type { Character, Backup } from '../../api/companion'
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
  backup,
  target,
  send,
  busy,
  imported,
  cancel,
}: {
  blueprint: Character
  backup?: Backup
  target?: { id: string; revision: number }
  send: Send
  busy: boolean
  imported?: boolean
  cancel?: () => void
}) {
  const [name, rename] = useState(imported ? blueprint.config.name : '')
  const [keep, toggle] = useState(!!backup)
  const [agreed, agree] = useState(false)
  const { traits: grown, ...clean } = blueprint
  const character: Character = keep || backup ? blueprint : clean
  const { config, avatar, style, harness, about } = character
  const levels = character.traits ?? config.base
  return (
    <div className="lab lab-transfer">
      <header>
        <small>
          {imported ? tr('Импорт') : tr('Перенос')} / {backup?.format ?? character.format}
        </small>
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
        {character.outlook && (
          <>
            <dt>{tr('Темперамент')}</dt>
            <dd>{character.outlook.temperament || '—'}</dd>
            <dt>{tr('Ценности')}</dt>
            <dd>{character.outlook.values || '—'}</dd>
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
      {harness?.graph && (
        <details>
          <summary>
            {tr('Цикл персонажа')} · v{harness.graph.revision}
          </summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {JSON.stringify(harness.graph, null, 2)}
          </pre>
        </details>
      )}
      {!backup && grown && (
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
      {backup ? (
        <div className="lab-backup">
          <h4>{tr('Личная копия')}</h4>
          <Experience mind={backup.mind} />
          <ul>
            {backup.memories.map((quote, i) => (
              <li key={i}>
                {quote}
                <small>
                  <SourceLabel source={backup.memorySources?.[i]} proposal />
                </small>
              </li>
            ))}
          </ul>
          <label>
            <input type="checkbox" checked={agreed} onChange={(e) => agree(e.target.checked)} />{' '}
            {tr('Я проверил воспоминания и разрешаю использовать их в новых разговорах.')}
          </label>
        </div>
      ) : (
        <p>
          {tr(
            'Имя, роль, цель, облик, публичное описание, черты и харнес видны получателю. Воспоминания, переписка, отношения, VRM и ключи остаются у вас.',
          )}
        </p>
      )}
      <div className="sg-actions">
        {!backup && (
          <button className="sg-primary" onClick={() => downloadGraph(character, 'kepos.character.json')}>
            {tr('Скачать персонажа')}
          </button>
        )}
        {target && (
          <button
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  tr(
                    'Файл содержит подтверждённые цитаты, опыт, имена знакомых и названия моделей. Храните его у себя. Скачать личную копию?',
                  ),
                )
              )
                void send({ op: 'backup', ...target })
            }}
          >
            {tr('Личная копия с памятью')}
          </button>
        )}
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
            disabled={busy || !name.trim() || (!!backup && !agreed)}
            onClick={() =>
              void send(
                backup
                  ? { op: 'restore', snapshot: backup, name: name.trim() }
                  : { op: 'instantiate', character, name: name.trim(), experience: keep },
              )
            }
          >
            {imported ? tr('Создать из шаблона') : tr('Создать копию')}
          </button>
        </div>
      </div>
      {!backup && <Space key={String(keep)} character={character} />}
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
  open: (template: Character, backup?: Backup) => void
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
            if (f.size > 196608) throw Error()
            const data = JSON.parse(await f.text())
            warn(
              !(await send(
                data?.format === 'kepos.private/1'
                  ? { op: 'previewBackup', snapshot: data }
                  : { op: 'preview', character: data },
                open,
              )),
            )
          } catch {
            warn(true)
          }
        }}
      />
      <button type="button" disabled={busy} onClick={() => file.current?.click()}>
        {tr('Импорт персонажа')}
      </button>
      {invalid && <p role="alert">{tr('Ожидается kepos.character/1 или kepos.private/1 до 192 КБ.')}</p>}
    </>
  )
}
