import { tr, uiText, locale } from '../i18n'
import { useState } from 'react'
import type { Memory, OwnerApi, Resident } from '../api/owner'
import { describe } from '../api/transport'
import { Modal } from '../components/Modal'
import type { Edit } from './Editor'
import type { Models } from './useModels'

const partial = (m: Memory) => !m.processes || [m.ollama, m.llama].includes('unknown')
export function loaded(memory?: Memory) {
  if (!memory) return '…'
  const count = memory.rows.length
  return partial(memory) ? (count ? count + '+' : '?') : count
}
const status = { online: 'в сети', offline: 'выключен', unknown: 'нет данных' }
const size = (bytes: number) =>
  bytes
    ? (bytes / 2 ** 30).toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) +
      ' ' +
      tr('ГиБ')
    : tr('нет данных')

type Props = { api: OwnerApi; hub: Models; message: string; edit: (edit: Edit) => void; close: () => void }
export function MemoryPanel({ api, hub, message, edit, close }: Props) {
  const [report, set] = useState(message)
  const { memory: m, scan, scanError } = hub
  const targets = m?.rows.filter((r) => !r.reason) ?? []
  function release(rows: Resident[]) {
    edit({
      title: rows.length > 1 ? tr('Выгрузить модели?') : tr('Выгрузить модель?'),
      quote: rows.map((r) => r.name).join('\n'),
      label: tr('Выгрузить'),
      caption:
        tr('Файлы останутся на диске.') +
        ' ' +
        (rows.some((r) => r.id === 'llama')
          ? tr('Для llama.cpp завершится сервер на порту 8080.') + ' '
          : '') +
        tr('Убедитесь, что другие программы не используют эти модели.'),
      submit: async (_, signal) => {
        const results = []
        let released = 0
        for (const { id, key, name } of rows) {
          if (signal.aborted) break
          try {
            await api.call('/release', { id, key, confirm: true })
            released++
            results.push(name + ' ' + tr('· выгружена'))
          } catch (error) {
            results.push(name + ' · ' + describe(error))
          }
        }
        set(results.join('\n'))
        await Promise.all([hub.refresh(), scan()])
        if (!signal.aborted && hub.waiting && released === rows.length) {
          close()
          void hub.resume()
        }
      },
    })
  }
  return (
    <Modal
      id="ram"
      title={tr('Модели в памяти')}
      close={() => {
        hub.cancel()
        close()
      }}
    >
      {m && (
        <>
          <strong id="capacity">
            {tr('ОЗУ') + ' '}
            {size(m.total)} · {partial(m) ? tr('обнаружено') + ' ' : tr('в памяти') + ' '}
            {m.rows.length}
          </strong>
          <p id="services">
            {tr('Сервер llama.cpp') + ' '}
            {uiText(status[m.llama])}
            {' ' + tr('· Сервер Ollama') + ' '}
            {uiText(status[m.ollama])}
            {!m.processes && ' ' + tr('· процессы недоступны')}
          </p>
          <div id="residents">
            {!m.rows.length && (
              <p>
                {partial(m)
                  ? tr('Не удалось получить все данные.')
                  : tr('Загруженных моделей не обнаружено.')}
              </p>
            )}
            {m.rows.map((row) => (
              <section className="resident" key={row.id + row.key}>
                <div className="actions">
                  <small>{row.engine}</small>
                  <button disabled={!!row.reason || m.busy} onClick={() => release([row])}>
                    {tr('Выгрузить')}
                  </button>
                </div>
                <strong>{row.name}</strong>
                {!!row.bytes && (
                  <progress max={m.total} value={row.bytes} aria-label={row.name + ' · ' + size(row.bytes)} />
                )}
                <p>
                  {size(row.bytes)} · {row.basis}
                  {row.weights ? ' ' + tr('/ веса') + ' ' + size(row.weights) : ''}
                </p>
                {(row.reason || m.busy) && (
                  <p className="reason">{row.reason || tr('Дождитесь окончания операции.')}</p>
                )}
              </section>
            ))}
          </div>
        </>
      )}
      <p id="estimate">
        {tr(
          'Шкала показывает долю от объёма ОЗУ. Для llama.cpp указан RSS процесса без части буферов GPU. Размер весов приведён отдельно. Данные Ollama получены от её сервера.',
        )}
      </p>
      <label className="permit">
        <input
          type="checkbox"
          id="multiple"
          checked={hub.allowMultiple}
          onChange={(e) => hub.permit(e.target.checked)}
        />{' '}
        {tr('Разрешить загрузку нескольких моделей в этой вкладке')}
      </label>
      <div className="actions">
        {hub.waiting && hub.allowMultiple && !m?.rows.some((r) => r.id === 'llama') && (
          <button
            onClick={() => {
              close()
              void hub.resume()
            }}
          >
            {tr('Продолжить загрузку')}
          </button>
        )}
        <button id="rescan" onClick={scan}>
          {tr('Обновить')}
        </button>
        <button id="releaseAll" disabled={!targets.length || m?.busy} onClick={() => release(targets)}>
          {tr('Выгрузить все')}
        </button>
      </div>
      <p id="memoryStatus" role="status">
        {scanError || report}
      </p>
    </Modal>
  )
}
