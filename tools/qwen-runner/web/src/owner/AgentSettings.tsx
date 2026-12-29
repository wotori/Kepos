import { useEffect, useState } from 'react'
import { agentSettings, checkDurations, defaultAgent, maxRepairs } from '../../../kepos/strategy-settings.mjs'
import type { AgentSettings, CoreCapabilities } from '../api/owner'
import './agent-settings.css'

const storageKey = 'kepos.agent.v2'
const previousKey = 'kepos.agent.v1'

// The owner takes a fresh snapshot for each job, including queued forks.
// When storage is blocked, keep the last selection for the lifetime of the tab.
export function agentPreferences() {
  let temporary: AgentSettings | undefined
  function save(value: AgentSettings) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(value))
      temporary = undefined
    } catch {
      temporary = value
    }
  }
  function read() {
    if (temporary) return temporary
    try {
      const current = localStorage.getItem(storageKey)
      const value = current ?? localStorage.getItem(previousKey)
      if (value) {
        const settings = agentSettings(JSON.parse(value))
        // The old 'chat' strategy never grants a mode. Every new tab opens in Chat.
        if (settings.strategy === 'chat') settings.strategy = 'repair'
        if (current === null) save(settings)
        return settings
      }
    } catch {
      // Ignore malformed or unavailable preferences.
    }
    return agentSettings()
  }
  return {
    read,
    save,
    get temporary() {
      return !!temporary
    },
  }
}

export function AgentPanel({
  preferences,
  core,
}: {
  preferences: ReturnType<typeof agentPreferences>
  core?: CoreCapabilities
}) {
  const [settings, set] = useState(preferences.read)
  const { strategy, checkSeconds, maxRepairs: retries, thinking } = settings
  const changed =
    strategy !== defaultAgent.strategy ||
    thinking !== defaultAgent.thinking ||
    retries !== defaultAgent.maxRepairs ||
    checkSeconds !== defaultAgent.checkSeconds
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) set(preferences.read())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [preferences])
  function change(patch: Partial<AgentSettings>) {
    const next = agentSettings({ ...settings, ...patch })
    preferences.save(next)
    set(next)
  }
  return (
    <div className="agent-settings">
      {core && (
        <div className="agent-core" role="note">
          <strong>Kepos Core · Rust</strong>
          Точечные правки и генерация по частям доступны в режиме «До успешной проверки».
          {core.recovery && ' При перезапуске ядро сверяет состояние очереди задач.'}
        </div>
      )}
      <label className="agent-option">
        Стратегия
        <select
          aria-label="Стратегия"
          value={strategy}
          onChange={(e) => change({ strategy: e.currentTarget.value as AgentSettings['strategy'] })}
        >
          <option value="repair">До успешной проверки</option>
          <option value="once">Одна попытка</option>
        </select>
      </label>
      <div className="agent-summary" aria-live="polite">
        {strategy === 'once' ? (
          'Агент подготовит файл один раз. Если проверка не пройдёт, он сообщит об ошибке и оставит файл без изменений.'
        ) : (
          <>
            <strong>До {retries + 1} попыток</strong>
            После ошибки агент попробует исправить файл. Он остановится, когда проверка пройдёт или закончатся
            попытки. Если ответ оборвётся по лимиту, агент продолжит файл по частям. До четырёх частей на
            попытку.
          </>
        )}
      </div>
      {strategy === 'repair' && (
        <div className="agent-repairs">
          <label htmlFor="agent-repairs">Исправлений после ошибки</label>
          <output htmlFor="agent-repairs">{retries}</output>
          <input
            id="agent-repairs"
            type="range"
            aria-label="Исправлений после ошибки"
            min={1}
            max={maxRepairs}
            value={retries}
            onChange={(e) => change({ maxRepairs: e.currentTarget.valueAsNumber })}
          />
        </div>
      )}
      <div>
        <label className="agent-option">
          Время проверки запуска
          <select
            aria-label="Время проверки запуска"
            value={checkSeconds}
            onChange={(e) => change({ checkSeconds: Number(e.currentTarget.value) })}
          >
            {checkDurations.map((seconds) => (
              <option key={seconds} value={seconds}>
                {seconds} с
              </option>
            ))}
          </select>
        </label>
        <div className="agent-hint">
          На Mac агент проверяет запуск Python и JavaScript на изолированной копии файла.{' '}
          {core?.gameProbe
            ? 'В новых консольных играх на Python агент проверяет смену кадра после D и выход по Q.'
            : 'Первый вывод подтверждает только запуск программы.'}
          {core?.conditionalRepair && (
            <p>
              «Запусти demo.py, если будет ошибка — исправь её». Агент проверит исходный файл. Правка начнётся
              только при ошибке и сохранится после повторной проверки.
            </p>
          )}
        </div>
      </div>
      <div>
        <label className="agent-option">
          Краткий план агента
          <input
            type="checkbox"
            checked={thinking}
            onChange={(e) => change({ thinking: e.currentTarget.checked })}
          />
        </label>
        <div className="agent-hint">
          При создании или изменении файла агент может показать план. Этапы работы видны всегда. Для обычного
          чата выберите «Сразу» или «Обдумать» в меню модели.
        </div>
      </div>
      <div className="appearance-actions">
        <span>
          {preferences.temporary
            ? 'Изменения действуют до перезагрузки вкладки.'
            : 'Изменения сохраняются в браузере и действуют со следующего запроса.'}
        </span>
        <button type="button" disabled={!changed} onClick={() => change(defaultAgent)}>
          Вернуть по умолчанию
        </button>
      </div>
    </div>
  )
}
