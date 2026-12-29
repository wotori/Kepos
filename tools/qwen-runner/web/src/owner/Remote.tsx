import { nativeHost } from '../api/native'
import { LanguagePicker } from '../i18n/LanguagePicker'
import { tr, useLanguage } from '../i18n'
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
  useLanguage()
  const storageKey = remote ? storage : 'token'
  const cloud = viaCloudflare()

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
      .catch(() => report(tr('Проверьте подключение к Kepos и обновите страницу.')))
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
            <LanguagePicker compact />
          </div>
          <h1>{tr('Откройте ссылку в своей вкладке')}</h1>
          <p>
            {tr(
              'Ссылка указывает место в переписке. Доступ к истории остаётся в той вкладке, которую открыл Kepos.',
            )}
          </p>
          {nativeHost ? (
            <p>{tr('Нажмите Enter в окне make kepos-native-web, чтобы открыть новую вкладку.')}</p>
          ) : (
            <p>
              {tr(
                'Вставьте адрес в «Открыть по ссылке» в авторизованной вкладке или в терминал, где работает',
              )}{' '}
              <code>make kepos</code>
              {tr(', и нажмите Enter.')}
            </p>
          )}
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
        if (response.status === 429) {
          report(
            privateGpu
              ? tr('Запросите новый код на компьютере.')
              : tr('Слишком много попыток. Подождите минуту.'),
          )
        } else if (privateGpu) {
          report(tr('Проверьте код Ekza GPU на домашнем компьютере.'))
        } else if (
          response.status === 403 &&
          (await response.json().catch(() => null))?.error === 'invalid_code'
        ) {
          change('')
          report(
            tr('Проверьте код Kepos. Введите 12 цифр для этой ссылки из текущего запуска на компьютере.'),
          )
        } else if (response.status === 403 || response.status === 401) {
          report(
            cloud
              ? tr('Не удалось подтвердить доступ. Обновите страницу и снова войдите через Cloudflare.')
              : tr('Проверьте подключение и учётную запись Tailscale.'),
          )
        } else {
          report(tr('Не удалось подключиться к Kepos. Проверьте, работает ли сервер на компьютере.'))
        }
        return
      }
      const session = await response.json()
      change('')
      sessionStorage.setItem(storageKey, session.token)
      unlock(session.token)
    } catch {
      report(
        viaCloudflare()
          ? tr('Обновите страницу для входа через Cloudflare Access.')
          : tr('Проверьте подключение к Tailscale и домашнему компьютеру.'),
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
          <LanguagePicker compact />
        </div>
        <h1>{tr('Вход на домашний компьютер')}</h1>
        {cloud && <p>{tr('Шаг 2 из 2 · Вход в Kepos')}</p>}
        {privateGpu ? (
          <p>
            {tr('Ekza GPU · На компьютере выполните') + ' '}
            <code>node ekza-gpu.mjs --code</code>
            {' ' + tr('в папке загрузки. Код действует пять минут.')}
          </p>
        ) : cloud ? (
          <p>
            {tr(
              'Введите 12 цифр из терминала на компьютере, где запущена эта ссылка Kepos. Код из письма нужен только для входа в Cloudflare Access.',
            )}
          </p>
        ) : (
          <p>{tr('Введите 12 цифр из окна терминала, в котором запущен Kepos.')}</p>
        )}
        <label htmlFor="pairCode">{tr('Код входа')}</label>
        <input
          autoFocus
          id="pairCode"
          type="password"
          inputMode="numeric"
          autoComplete={cloud ? 'off' : 'one-time-code'}
          value={value}
          onChange={(e) => {
            const next = e.target.value.replace(/\s/g, '')
            change(next)
            report(/^\d{0,12}$/.test(next) ? '' : tr('Введите ровно 12 цифр. Можно с пробелами.'))
          }}
          placeholder="•••• •••• ••••"
        />
        <button className="primary" disabled={busy || !/^\d{12}$/.test(value)}>
          {tr('Открыть Kepos')}
        </button>
        <p role="status">{error}</p>
      </form>
    </main>
  )
}
