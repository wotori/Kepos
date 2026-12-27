import { useEffect, useState, type ReactNode } from 'react'
import { ownerCredentials, viaCloudflare } from '../api/access'

const privateGpu = document.documentElement.dataset.privateGpu === 'true'
const storage = 'kepos.remote'
export function lockRemote() {
  sessionStorage.removeItem(storage)
  location.replace('/')
}

// Never accept a URL fragment as a remote credential. The owner enters the
// pairing code once in this tab. Discard it as soon as the server responds.
export function OwnerSession({
  children,
  remote,
  launch,
}: {
  children: (token: string) => ReactNode
  remote: boolean
  launch: string
}) {
  const storageKey = remote ? storage : 'token'

  const [token, unlock] = useState(launch)
  const [value, change] = useState('')
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  useEffect(() => {
    if (launch) return
    const prior = sessionStorage.getItem(storageKey)
    if (!prior) return
    wait(true)
    void fetch('/session', {
      method: 'POST',
      credentials: ownerCredentials(),
      redirect: 'error',
      headers: { 'X-Session': prior },
    })
      .then((response) => {
        if (response.ok) unlock(prior)
        else sessionStorage.removeItem(storageKey)
      })
      .catch(() => report('Проверьте подключение к Kepos и обновите страницу.'))
      .finally(() => wait(false))
  }, [storageKey, launch])
  if (token) return children(token)
  if (!remote)
    return (
      <main id="pairing">
        <div className="locked-local">
          <div className="brand">
            <span className="kepos-mark" aria-hidden />
            <span className="wordmark">Kepos</span>
          </div>
          <h1>Откройте ссылку в своей вкладке</h1>
          <p>
            Ссылка указывает место в переписке. Доступ к истории остаётся в той вкладке, которую открыл Kepos.
          </p>
          <p>
            Вставьте адрес в «Открыть по ссылке» в авторизованной вкладке или в терминал, где работает{' '}
            <code>make kepos</code>, и нажмите Enter.
          </p>
          {error && <p role="status">{error}</p>}
        </div>
      </main>
    )
  async function enter() {
    const code = value.replace(/\s/g, '')
    if (busy || !/^\d{12}$/.test(code)) return
    wait(true)
    report('')
    try {
      const response = await fetch('/pair', {
        method: 'POST',
        credentials: ownerCredentials(),
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      })
      if (!response.ok) {
        report(
          response.status === 429
            ? privateGpu
              ? 'Запросите новый код на компьютере.'
              : 'Слишком много попыток. Подождите минуту.'
            : 'Проверьте код и учётную запись ' + (viaCloudflare() ? 'Cloudflare Access.' : 'Tailscale.'),
        )
        return
      }
      const session = await response.json()
      change('')
      sessionStorage.setItem(storageKey, session.token)
      unlock(session.token)
    } catch {
      report(
        viaCloudflare()
          ? 'Обновите страницу для входа через Cloudflare Access.'
          : 'Проверьте подключение к Tailscale и домашнему компьютеру.',
      )
    } finally {
      wait(false)
    }
  }
  return (
    <main id="pairing">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void enter()
        }}
      >
        <div className="brand">
          <span className="kepos-mark" aria-hidden />
          <span className="wordmark">Kepos</span>
        </div>
        <h1>Вход на домашний компьютер</h1>
        {viaCloudflare() && <p>Cloudflare Access · учётная запись подтверждена</p>}
        {privateGpu ? (
          <p>
            Ekza GPU · На компьютере выполните <code>node ekza-gpu.mjs --code</code> в папке загрузки. Код
            действует пять минут.
          </p>
        ) : (
          <p>Введите 12 цифр из окна терминала, в котором запущен Kepos.</p>
        )}
        <label htmlFor="pairCode">Код входа</label>
        <input
          autoFocus
          id="pairCode"
          type="password"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={value}
          onChange={(e) => change(e.target.value.replace(/\s/g, '').slice(0, 12))}
          placeholder="•••• •••• ••••"
        />
        <button className="primary" disabled={busy || !/^\d{12}$/.test(value)}>
          Открыть Kepos
        </button>
        <p role="status">{error}</p>
      </form>
    </main>
  )
}
