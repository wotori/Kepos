import { useEffect, useState, type ReactNode } from 'react'

const storage = 'kepos.remote'
export function lockRemote() {
  sessionStorage.removeItem(storage)
  location.replace('/')
}

// Never accept a URL fragment as a remote credential. The owner enters the
// pairing code once in this tab. Discard it as soon as the server responds.
export function Remote({ children }: { children: (token: string) => ReactNode }) {
  const [token, unlock] = useState('')
  const [value, change] = useState('')
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  useEffect(() => {
    const prior = sessionStorage.getItem(storage)
    if (!prior) return
    wait(true)
    void fetch('/session', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { 'X-Session': prior },
    })
      .then((response) => {
        if (response.ok) unlock(prior)
        else sessionStorage.removeItem(storage)
      })
      .catch(() => report('Проверьте подключение к Tailscale и обновите страницу.'))
      .finally(() => wait(false))
  }, [])
  if (token) return children(token)
  async function enter() {
    const code = value.replace(/\s/g, '')
    if (busy || !/^\d{12}$/.test(code)) return
    wait(true)
    report('')
    try {
      const response = await fetch('/pair', {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      })
      if (!response.ok) {
        report(
          response.status === 429
            ? 'Слишком много попыток. Подождите минуту.'
            : 'Проверьте код и учётную запись Tailscale.',
        )
        return
      }
      const session = await response.json()
      change('')
      sessionStorage.setItem(storage, session.token)
      unlock(session.token)
    } catch {
      report('Проверьте подключение к Tailscale и домашнему Mac.')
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
        <h1>Вход на домашний Mac</h1>
        <p>Введите 12 цифр из окна терминала, в котором запущен Kepos.</p>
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
