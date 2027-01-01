import { useState } from 'react'
import type { Companion, MindState } from '../../api/companion'
import { tr } from '../../i18n'
import type { Send } from './Lab'
import { SourceLabel } from './SourceLabel'

export function Experience({ mind }: { mind: MindState }) {
  const channels = { field: tr('Поле'), talk: tr('Разговор'), simulation: tr('Шаг мира') }
  return (
    <div className="lab-experience">
      {mind.focus && (
        <div>
          <small>{tr('Сейчас важно')}</small>
          <p>{mind.focus}</p>
        </div>
      )}
      {mind.reflection && (
        <div>
          <small>
            {tr('Последний вывод')} · <SourceLabel source={mind.episodes.at(-1)?.source} />
          </small>
          <p>{mind.reflection}</p>
        </div>
      )}
      {mind.bonds.length > 0 && (
        <div>
          <small>{tr('Отношения')}</small>
          {mind.bonds.map((b) => (
            <div className="lab-bond" key={b.peer}>
              <strong>
                {b.name}
                {b.peer.startsWith('#') ? ' · ' + tr('Архив') : ''}
              </strong>
              <span>
                {tr('Встречи')} · {b.encounters}
              </span>
              <span>
                {tr('Доверие')} · {b.trust}
              </span>
              <span>
                {tr('Напряжение')} · {b.tension}
              </span>
              <small>
                {tr('Последний ход')} · <SourceLabel source={b.source} />
              </small>
            </div>
          ))}
        </div>
      )}
      {mind.summary && (
        <div>
          <small>
            {tr('Сжато эпизодов')} · {mind.compacted}
          </small>
          <p>{mind.summary}</p>
        </div>
      )}
      {mind.episodes.length > 0 && (
        <details>
          <summary>
            {tr('Эпизоды')} · {mind.episodes.length}
          </summary>
          {[...mind.episodes].reverse().map((e) => (
            <div className="lab-episode" key={e.step}>
              <small>
                {channels[e.channel]} · {e.step} · <SourceLabel source={e.source} />
              </small>
              <p>{e.lesson}</p>
            </div>
          ))}
        </details>
      )}
      {!!mind.episodes.length && (
        <small>
          {tr('Указан источник действия. Выводы, отношения и изменения черт рассчитывает движок.')}
        </small>
      )}
    </div>
  )
}

export function Mind({ person, send, busy }: { person: Companion; send?: Send; busy?: boolean }) {
  const { mind } = person
  const [temperament, setTemperament] = useState(mind.temperament)
  const [values, setValues] = useState(mind.values)
  const [saved, notify] = useState(false)
  const dirty = temperament.trim() !== mind.temperament || values.trim() !== mind.values
  return (
    <div className={'lab-mind' + (send ? ' lab' : '')}>
      <header>
        <strong>
          {tr('Настроение')} · {mind.mood > 0 ? '+' : ''}
          {mind.mood}
        </strong>
        <div className="lab-mood" aria-hidden>
          <i style={{ left: (mind.mood + 100) / 2 + '%' }} />
        </div>
      </header>
      {send && (
        <fieldset disabled={busy}>
          <label>
            {tr('Темперамент')}
            <input
              maxLength={80}
              value={temperament}
              placeholder={tr('Спокоен, но легко увлекается')}
              onChange={(e) => {
                setTemperament(e.target.value)
                notify(false)
              }}
            />
          </label>
          <label>
            {tr('Ценности')}
            <input
              maxLength={160}
              value={values}
              placeholder={tr('Честность и любопытство')}
              onChange={(e) => {
                setValues(e.target.value)
                notify(false)
              }}
            />
          </label>
          <div className="sg-actions">
            <button
              className="sg-primary"
              disabled={!dirty}
              onClick={async () =>
                notify(
                  await send({
                    op: 'outlook',
                    id: person.id,
                    revision: person.revision,
                    temperament: temperament.trim(),
                    values: values.trim(),
                  }),
                )
              }
            >
              {tr('Сохранить ориентиры')}
            </button>
            {saved && <small role="status">{tr('Сохранено')}</small>}
          </div>
        </fieldset>
      )}
      {send && !mind.episodes.length && (
        <p>{tr('После первых ходов здесь появятся опыт, новые цели и отношение к соседям.')}</p>
      )}
      <Experience mind={mind} />
    </div>
  )
}
