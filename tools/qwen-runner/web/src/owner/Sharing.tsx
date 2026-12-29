import { tr, locale } from '../i18n'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Invitation, OwnerApi } from '../api/owner'
import { describe } from '../api/transport'
import { Modal } from '../components/Modal'
import type { Models } from './useModels'

function Link({ url, code, report }: { url: string; code?: string; report: (value: string) => void }) {
  const [copied, set] = useState(false)
  const link = useRef<HTMLInputElement>(null)
  const qr = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (!code) return
    const png = Uint8Array.from(atob(code), (c) => c.charCodeAt(0))
    const canvas = qr.current!
    void createImageBitmap(new Blob([png], { type: 'image/png' }))
      .then((image) => {
        if (canvas.isConnected) {
          canvas.width = canvas.height = image.width * 5
          const ctx = canvas.getContext('2d')!
          ctx.imageSmoothingEnabled = false
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
          canvas.hidden = false
        }
        image.close()
      })
      .catch(() => {
        /* The copyable local URL remains available. */
      })
  }, [code])
  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      set(true)
    } catch {
      link.current?.select()
      report(tr('Нажмите ⌘C, чтобы скопировать ссылку.'))
    }
  }
  return (
    <div id="shareLink">
      <canvas ref={qr} id="qr" hidden aria-label={tr('QR-код для входа в гостевой чат')} />
      <div className="row">
        <input
          ref={link}
          type="text"
          readOnly
          id="inviteURL"
          value={url}
          aria-label={tr('Одноразовая ссылка')}
        />
        <button id="copyLink" className="primary" onClick={copy}>
          {copied ? tr('Скопировано') : tr('Скопировать')}
        </button>
      </div>
    </div>
  )
}

type Props = { api: OwnerApi; hub: Models; close: () => void; badge: (active: boolean) => void }
export function Sharing({ api, hub, close, badge }: Props) {
  const [selected, select] = useState('')
  const model = selected || hub.model
  const [info, set] = useState<Invitation>()
  const [pending, wait] = useState(false)
  const [error, report] = useState('')
  const sequence = useRef(0)
  const access = useCallback(
    async (action: 'status' | 'open' | 'close', chosen?: string) => {
      const version = ++sequence.current
      if (action !== 'status') wait(true)
      try {
        const data = await api.call('/guest', { action, model: chosen })
        if (version !== sequence.current) return
        badge(!!data.expires)
        set(data)
        report('')
      } catch (error) {
        if (version === sequence.current) report(describe(error))
      } finally {
        if (version === sequence.current) wait(false)
      }
    },
    [api, badge],
  )
  useEffect(() => {
    void access('status')
  }, [access])
  useEffect(() => {
    if (!info?.expires || pending) return
    const timer = setInterval(() => void access('status'), 5000)
    return () => clearInterval(timer)
  }, [info?.expires, access, pending])
  return (
    <Modal id="sharing" title={tr('Гостевой доступ')} close={close}>
      <p>
        {tr(
          'Один человек в вашей сети получит отдельный чат на 30 минут. Ваша история, заметки и настройки останутся закрыты.',
        )}
      </p>
      {info && !info.expires && (
        <section id="shareSetup">
          <label htmlFor="shareModel">{tr('Модель гостя')}</label>
          <select id="shareModel" value={model} onChange={(e) => select(e.target.value)}>
            {hub.models
              .filter((m) => !m.load)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
          </select>
          <p>
            {tr(
              'Ollama может загрузить выбранную модель при первом вопросе. Гостевой диалог хранится в памяти до отключения.',
            )}
          </p>
          <button
            id="issue"
            className="primary"
            disabled={!model || pending}
            onClick={() => access('open', model)}
          >
            {tr('Создать приглашение')}
          </button>
        </section>
      )}
      {!!info?.expires && (
        <section id="shareActive">
          <strong id="shareInfo">
            {info.label}
            {' ' +
              tr('· до {time}').replace(
                '{time}',
                new Date(info.expires).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }),
              )}
          </strong>
          {info.url && <Link key={info.url} url={info.url} code={info.code} report={report} />}
          <p id="shareState">
            {info.used
              ? tr('Гость вошёл. Ссылка больше не действует.')
              : tr('Покажите QR-код гостю или передайте ему ссылку. Она сработает один раз.')}
          </p>
          <button id="revoke" disabled={pending} onClick={() => access('close')}>
            {tr('Отключить гостевой доступ')}
          </button>
        </section>
      )}
      <p id="shareError" role="status">
        {error || (!model && !info?.expires ? tr('Сначала подключите локальную модель.') : '')}
      </p>
      <p className="hint">
        {tr(
          'Только для доверенной Wi-Fi сети. Сообщения передаются по HTTP без шифрования. Оставьте терминал открытым.',
        )}
      </p>
    </Modal>
  )
}
