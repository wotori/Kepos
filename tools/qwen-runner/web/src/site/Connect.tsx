import { tr } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import { type Model } from '../api/owner'
import { describe } from '../api/transport'
import { providers, discover, type Provider, type Config } from './local'

export function Connect({
  initial,
  connected,
}: {
  initial?: Provider
  connected: (config: Config, models: Model[]) => void
}) {
  const embedded = document.documentElement.dataset.airllm === 'true'
  const [provider, setProvider] = useState<Provider>(initial ?? (embedded ? 'airllm' : 'ollama'))
  const air = provider === 'airllm'
  const [port, setPort] = useState(String(providers[provider].port))
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function connect() {
    if (busy) return
    const config = { provider, port: Number(port), key: key.trim() }
    const request = new AbortController()
    pending.current = request
    setBusy(true)
    setError('')
    try {
      const models = await discover(config, AbortSignal.any([request.signal, AbortSignal.timeout(30000)]))
      if (!request.signal.aborted) connected(config, models)
    } catch (e) {
      if (!request.signal.aborted) setError(describe(e))
    } finally {
      setBusy(false)
    }
  }
  const ollama = provider === 'ollama'
  const local = location.hostname === '127.0.0.1'
  return (
    <form
      className="connect"
      onSubmit={(e) => {
        e.preventDefault()
        void connect()
      }}
    >
      <fieldset disabled={busy}>
        <label>
          {tr('Сервер')}
          <select
            value={provider}
            onChange={(e) => {
              const next = e.target.value as Provider
              setProvider(next)
              setPort(String(providers[next].port))
              setKey('')
              setError('')
            }}
          >
            {Object.entries(providers)
              .filter(([id]) => id !== 'airllm' || embedded)
              .map(([value, p]) => (
                <option key={value} value={value}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          {tr('Порт')}
          <input
            type="number"
            readOnly={air}
            required
            min="1024"
            max="65535"
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
        </label>
        {!ollama && !air && (
          <label className="local-key">
            {tr('Ключ локального сервера, если нужен')}
            <input
              type="password"
              autoComplete="off"
              value={key}
              placeholder={tr('Только для 127.0.0.1')}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
        )}
        <button className="primary" type="submit">
          {busy ? tr('Ищу модели…') : tr('Подключить модели →')}
        </button>
      </fieldset>
      <div role="status">{error}</div>
      <details open={error ? true : undefined}>
        <summary>
          {tr('Как настроить') + ' '}
          {providers[provider].name}
        </summary>
        {air ? (
          <p>
            {tr(
              'Gemma 4 работает на CPU в этом окне Kepos. Дождитесь ответа перед отправкой следующего вопроса. Для остановки нажмите Ctrl+C в терминале запуска.',
            )}
          </p>
        ) : ollama ? (
          <>
            <p>
              {tr('Установите')}{' '}
              <a href="https://ollama.com/download" target="_blank" rel="noreferrer">
                Ollama
              </a>{' '}
              {tr('и скачайте модель, например') + ' '}
              <code>ollama pull gemma3:1b</code>.
            </p>
            {!local && (
              <>
                <p>
                  {tr('Если доверяете всем страницам на') + ' '}
                  <code>{location.origin}</code>
                  {tr(
                    ', разрешите этот источник для Ollama. Закройте уже запущенную Ollama и запустите сервер в терминале.',
                  )}
                </p>
                <pre>{'OLLAMA_ORIGINS=' + location.origin + ' ollama serve'}</pre>
                <p>{tr('В PowerShell')}</p>
                <pre>{'$env:OLLAMA_ORIGINS="' + location.origin + '"\nollama serve'}</pre>
                <a href="https://docs.ollama.com/faq" target="_blank" rel="noreferrer">
                  {tr('Настройка Ollama и CORS ↗')}
                </a>
              </>
            )}
          </>
        ) : (
          <p>
            {tr('Запустите') + ' '}
            {provider === 'studio' ? tr('локальный сервер LM Studio') : 'llama-server'}
            {' ' + tr('с моделью и API, совместимым с OpenAI. Нужны') + ' '}
            <code>/v1/models</code>
            {' ' + tr('и') + ' '}
            <code>/v1/chat/completions</code>
            {tr('. Разрешите CORS для') + ' '}
            <code>{location.origin}</code>
            {tr('. Если сервер разрешает все сайты, защитите его ключом доступа.')}
          </p>
        )}
        <p>
          {tr('Оставьте адрес сервера') + ' '}
          <code>127.0.0.1</code>
          {tr(
            '. Разрешите браузеру доступ к локальной сети, если он спросит. Не вводите ключи облачных сервисов.',
          )}
        </p>
      </details>
    </form>
  )
}
