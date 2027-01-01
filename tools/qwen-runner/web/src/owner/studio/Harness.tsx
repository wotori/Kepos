import { graphKey } from './graph'
import { CharacterGraph } from './CharacterGraph'
import { useState } from 'react'
import { tr, locale } from '../../i18n'
import type { ModelCheck, Companion, Harness, Character } from '../../api/companion'
import river from './river-checks.json'
import type { Model } from '../../api/owner'
import { Portrait, modes, useLab, type Library, type Send } from './Lab'

function presets(): Harness[] {
  return [
    {
      name: tr('Полевой исследователь'),
      initiative: 'ask',
      context: 6,
      instruction: tr(
        'Замечай противоречия и проверяй догадки. Опирайся на одну деталь из последней реплики.',
      ),
    },
    {
      name: tr('Посредник'),
      initiative: 'observe',
      context: 8,
      instruction: tr('Выслушай собеседника. Если мнения расходятся, найди точку согласия без нравоучений.'),
    },
    {
      name: tr('Первооткрыватель'),
      initiative: 'act',
      context: 3,
      instruction: tr(
        'Предложи маленький совместный эксперимент. Меняй план, когда замечаешь сопротивление.',
      ),
    },
  ]
}

export function Policies({
  person,
  send,
  busy,
  library,
  tested,
}: {
  person: Companion
  send: Send
  busy: boolean
  tested?: ModelCheck[]
  library: Library
}) {
  const options = presets()
  const [editing, edit] = useState(false)
  const [draft, set] = useState<Harness>(person.harness ?? options[0])
  const [note, notify] = useState('')
  const update = (patch: Partial<Harness>) => {
    set({ ...draft, ...patch })
    notify('')
  }
  const policy = { ...draft, name: draft.name.trim(), instruction: draft.instruction.trim() }
  const ready = !!policy.name && !!policy.instruction
  const same = (h?: Harness) =>
    !!h &&
    h.name === policy.name &&
    h.instruction === policy.instruction &&
    h.initiative === policy.initiative &&
    h.context === policy.context &&
    graphKey(h.graph) === graphKey(policy.graph)
  const saved = library.harnesses.find((p) => same(p.harness))
  const stored = !!saved
  const versions = library.harnesses.filter((p) => p.harness.name === policy.name).reverse()
  const graph = policy.graph ?? library.data.npc
  function select(h: Harness) {
    set(h)
    notify('')
  }
  const checks = (same(person.harness) ? tested : saved?.tested) ?? []
  const verified = river.policies.some((h) => same(h as Harness))
  const equip = async (harness: Harness | null) => {
    if (await send({ op: 'harness', id: person.id, revision: person.revision, harness }))
      notify(tr('Поведение обновлено'))
  }
  function tile(h: Harness, id?: number) {
    return (
      <div key={id ?? h.name}>
        <button aria-pressed={same(h)} onClick={() => select(h)}>
          <strong>{h.name}</strong>
          <span>
            {tr(modes[h.initiative])} · {h.context}
            {id !== undefined && ' · #' + id}
          </span>
        </button>
        {id !== undefined && (
          <button
            aria-label={tr('Убрать из библиотеки') + ' · ' + h.name}
            onClick={() => {
              if (confirm(tr('Убрать из библиотеки? Персонажи сохранят свои настройки.')))
                void library.refresh({ action: 'removeHarness', id })
            }}
          >
            ×
          </button>
        )}
      </div>
    )
  }
  return (
    <div className="lab lab-policy">
      <header>
        <small>
          {tr('Харнес')} / {person.config.name}
        </small>
        <h3>{person.harness?.name ?? tr('Базовое поведение')}</h3>
        <p>
          {tr(
            'Выберите основу, измените правила и примените их к спутнику. Библиотека хранит отдельные копии.',
          )}
        </p>
      </header>
      <fieldset disabled={busy || library.busy}>
        <div className="lab-shelf">{options.map((h) => tile(h))}</div>
        {!!library.harnesses.length && (
          <>
            <h4>
              {tr('Моя библиотека')} · {library.harnesses.length}
            </h4>
            <div className="lab-shelf lab-saved">
              {library.harnesses.map(({ id, harness }) => tile(harness, id))}
            </div>
          </>
        )}
        <div className="lab-cycle">
          <div>
            <strong>
              {tr('Цикл персонажа')} · v{graph.revision}
            </strong>
            <button onClick={() => edit(true)}>{tr('Открыть граф')}</button>
            {library.draft && (
              <button onClick={() => update({ graph: library.draft })}>{tr('Взять из конструктора')}</button>
            )}
            {policy.graph && (
              <button onClick={() => update({ graph: undefined })}>{tr('Стандартный цикл')}</button>
            )}
          </div>
          <p>
            {graph.nodes.length} {tr('узлов')} · {tr('Вызовы модели')} ≤ {graph.budget.modelCalls} ·{' '}
            {tr('Шаги')} ≤ {graph.budget.steps}
          </p>
          {versions.length > 0 && (
            <details>
              <summary>
                {tr('Сравнить версии')} · {versions.length}
              </summary>
              <ol>
                {versions.map(({ id, harness: h }) => (
                  <li key={id}>
                    <b>
                      #{id} · {tr(modes[h.initiative])} · {h.context}
                    </b>
                    <p>{h.instruction}</p>
                    {h.graph && (
                      <details>
                        <summary>
                          {tr('Цикл персонажа')} · v{h.graph.revision}
                        </summary>
                        <pre>{JSON.stringify(h.graph, null, 2)}</pre>
                      </details>
                    )}
                    <button disabled={same(h)} onClick={() => select(h)}>
                      {tr('Восстановить как черновик')}
                    </button>
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
        <div className="lab-tested" aria-live="polite">
          <small>{tr('Проверки этой версии')}</small>
          {verified && (
            <p>
              {tr('Пример «Переправа»')} · {river.models.map((m) => m.id).join(' / ')}
            </p>
          )}
          {checks.length === 0 ? (
            <p>{tr('У вас пока нет успешных ходов с моделью.')}</p>
          ) : (
            checks.map((c) => (
              <p key={c.model}>
                <strong>{c.model}</strong> · {tr('Ходов')} {c.turns} · {tr('Последний ход')} ·{' '}
                {c.kind === 'talk' ? tr('Разговор') : tr('Поле')} ·{' '}
                {new Date(c.lastAt).toLocaleDateString(locale())}
              </p>
            ))
          )}
        </div>
        <div className="lab-pair">
          <label>
            {tr('Название харнеса')}
            <input maxLength={36} value={draft.name} onChange={(e) => update({ name: e.target.value })} />
          </label>
          <label>
            {tr('Инициатива')}
            <select
              value={draft.initiative}
              onChange={(e) => update({ initiative: e.target.value as Harness['initiative'] })}
            >
              {Object.entries(modes).map(([v, label]) => (
                <option key={v} value={v}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          {tr('Как себя вести')}
          <textarea
            rows={3}
            maxLength={400}
            value={draft.instruction}
            onChange={(e) => update({ instruction: e.target.value.replace(/[\r\n]/g, ' ') })}
          />
        </label>
        <label>
          {tr('Глубина контекста')} · {draft.context}
          <input
            type="range"
            min="0"
            max="8"
            value={draft.context}
            onChange={(e) => update({ context: e.target.valueAsNumber })}
          />
        </label>
        <p>
          {draft.context
            ? tr(
                'Лимит на недавние реплики и отдельно на подтверждённые записи. На поле учитываются только слышимые реплики.',
              )
            : tr('Без прошлых реплик и личной памяти. Сохранённые записи останутся на месте.')}
        </p>
        <div className="sg-actions">
          <button
            className="sg-primary"
            disabled={!ready || same(person.harness)}
            onClick={() => void equip(policy)}
          >
            {tr('Применить к спутнику')}
          </button>
          <button
            disabled={!ready || stored || library.harnesses.length >= 64}
            onClick={async () => {
              if (await library.refresh({ action: 'saveHarness', harness: policy }))
                notify(tr('Сохранено в библиотеке'))
            }}
          >
            {stored ? tr('В библиотеке') : tr('В библиотеку')}
          </button>
          {person.harness && <button onClick={() => void equip(null)}>{tr('Снять харнес')}</button>}
        </div>
        {note && <small role="status">{note}</small>}
      </fieldset>
      {editing && (
        <CharacterGraph
          library={library}
          initial={graph}
          close={() => edit(false)}
          apply={(v) => {
            edit(false)
            update({ graph: v })
            notify(tr('Граф добавлен в черновик. Примените харнес к спутнику.'))
          }}
        />
      )}
    </div>
  )
}

export function ConnectionPanel({ id, models, busy }: { id: string; models: Model[]; busy: boolean }) {
  const { bindings, bind } = useLab()
  const current = bindings.get(id)
  const [choice, choose] = useState(current?.external ? 'external' : (current?.model ?? ''))
  const [name, type] = useState(current?.external ? current.model.slice('openrouter:'.length) : '')
  const [token, secret] = useState('')
  const [allow, consent] = useState(false)
  const external = choice === 'external'
  const ready = external
    ? allow &&
      /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9:._/-]+$/.test(name.trim()) &&
      /^[!-~]{12,512}$/.test(token.trim())
    : models.some((m) => !m.load && m.id === choice)
  function reset() {
    consent(false)
    secret('')
  }
  return (
    <div className="lab lab-connection">
      <header>
        <small>
          {tr('Подключение')} / {tr('До закрытия студии')}
        </small>
        <h3>{current?.model ?? tr('Общая модель')}</h3>
        <p>
          {tr(
            'Личная модель отвечает в разговоре и на поле в режиме «По персонажам». Для остальных можно оставить правила.',
          )}
        </p>
      </header>
      <fieldset disabled={busy}>
        <label>
          {tr('Источник ответов')}
          <select
            value={choice}
            onChange={(e) => {
              choose(e.target.value)
              reset()
            }}
          >
            <option value="">{tr('Общая модель')}</option>
            <option value="external">{tr('Внешний API · OpenRouter')}</option>
            {models
              .filter((m) => !m.load)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
          </select>
        </label>
        {external && (
          <>
            <label>
              {tr('Идентификатор модели')}
              <input
                placeholder="provider/model"
                value={name}
                onChange={(e) => type(e.target.value)}
                autoComplete="off"
                maxLength={160}
              />
            </label>
            <label>
              {tr('Токен OpenRouter')}
              <input
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => secret(e.target.value)}
                maxLength={512}
              />
            </label>
            <p>
              {tr(
                'При закрытии студии привязка снимается. Отдельно разрешённый фоновый сеанс хранит ключ в памяти до паузы или завершения. OpenRouter и провайдер получат профиль, харнес и контекст. В личном разговоре он может включать одобренные воспоминания. На поле передаются слышимые реплики. Возможна плата за каждый ход.',
              )}
            </p>
            <label className="lab-check">
              <input type="checkbox" checked={allow} onChange={(e) => consent(e.target.checked)} />
              {tr('Разрешаю передачу контекста и вызовы API')}
            </label>
          </>
        )}
        <div className="sg-actions">
          <button
            className="sg-primary"
            disabled={!ready}
            onClick={() => {
              bind(
                id,
                external
                  ? { model: 'openrouter:' + name.trim(), external: { token: token.trim() } }
                  : { model: choice },
              )
              reset()
            }}
          >
            {tr('Подключить модель')}
          </button>
          {current && (
            <button
              onClick={() => {
                bind(id)
                reset()
                choose('')
              }}
            >
              {tr('Отключить')}
            </button>
          )}
        </div>
        {current && <small role="status">{tr('Подключено для сеанса. Проверка при первом ходе.')}</small>}
      </fieldset>
    </div>
  )
}

// Starter designs are previewed by the same SDK as a file import. Merely
// browsing them must never create a database, bind a model or call a provider.
export function Samples({ busy, load }: { busy: boolean; load: (c: Character) => void }) {
  const options = presets()
  const designs: Character[] = [
    {
      format: 'kepos.character/1',
      config: {
        name: tr('Ива'),
        role: tr('Гидролог'),
        goal: tr('Найти безопасную переправу и проверить, меняется ли течение после дождя'),
        drive: 'learn',
        base: { curiosity: 88, empathy: 57, resolve: 42 },
        plasticity: 55,
      },
      avatar: 'kitten',
      style: 'reflective',
      about: tr('Веду дневник реки.'),
      harness: options[0],
    },
    {
      format: 'kepos.character/1',
      config: {
        name: tr('Ясень'),
        role: tr('Проводник'),
        goal: tr('Перебраться через реку до заката и не оставить никого позади'),
        drive: 'lead',
        base: { curiosity: 50, empathy: 68, resolve: 84 },
        plasticity: 38,
      },
      avatar: 'astronaut',
      style: 'concise',
      about: tr('Ищу путь через горы.'),
      harness: options[2],
    },
  ]
  return (
    <div className="lab-samples">
      <small>{tr('Для первой встречи')}</small>
      <div>
        {designs.map((c) => (
          <button type="button" disabled={busy} key={c.avatar} onClick={() => load(c)}>
            <Portrait avatar={c.avatar} />
            <span>
              <strong>{c.config.name}</strong>
              {c.config.role}
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
