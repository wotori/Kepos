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
    ? (bytes / 2 ** 30).toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) +
      ' ГиБ'
    : 'нет данных'

type Props = { api: OwnerApi; hub: Models; message: string; edit: (edit: Edit) => void; close: () => void }
export function MemoryPanel({ api, hub, message, edit, close }: Props) {
  const [report, set] = useState(message)
  const { memory: m, scan, scanError } = hub
  const targets = m?.rows.filter((r) => !r.reason) ?? []
  function release(rows: Resident[]) {
    edit({
      title: rows.length > 1 ? 'Выгрузить модели?' : 'Выгрузить модель?',
      quote: rows.map((r) => r.name).join('\n'),
      label: 'Выгрузить',
      caption:
        'Файлы останутся на диске. ' +
        (rows.some((r) => r.id === 'llama') ? 'Для llama.cpp завершится сервер на порту 8080. ' : '') +
        'Убедитесь, что другие программы не используют эти модели.',
      submit: async (_, signal) => {
        const results = []
        let released = 0
        for (const { id, key, name } of rows) {
          if (signal.aborted) break
          try {
            await api.call('/release', { id, key, confirm: true })
            released++
            results.push(name + ' · выгружена')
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
      title="Модели в памяти"
      close={() => {
        hub.cancel()
        close()
      }}
    >
      {m && (
        <>
          <strong id="capacity">
            ОЗУ {size(m.total)} · {partial(m) ? 'обнаружено ' : 'в памяти '}
            {m.rows.length}
          </strong>
          <p id="services">
            Сервер llama.cpp {status[m.llama]} · Сервер Ollama {status[m.ollama]}
            {!m.processes && ' · процессы недоступны'}
          </p>
          <div id="residents">
            {!m.rows.length && (
              <p>{partial(m) ? 'Не удалось получить все данные.' : 'Загруженных моделей не обнаружено.'}</p>
            )}
            {m.rows.map((row) => (
              <section className="resident" key={row.id + row.key}>
                <div className="actions">
                  <small>{row.engine}</small>
                  <button disabled={!!row.reason || m.busy} onClick={() => release([row])}>
                    Выгрузить
                  </button>
                </div>
                <strong>{row.name}</strong>
                {!!row.bytes && (
                  <progress max={m.total} value={row.bytes} aria-label={row.name + ' · ' + size(row.bytes)} />
                )}
                <p>
                  {size(row.bytes)} · {row.basis}
                  {row.weights ? ' / веса ' + size(row.weights) : ''}
                </p>
                {(row.reason || m.busy) && (
                  <p className="reason">{row.reason || 'Дождитесь окончания операции.'}</p>
                )}
              </section>
            ))}
          </div>
        </>
      )}
      <p id="estimate">
        Шкала показывает долю от объёма ОЗУ. Для llama.cpp указан RSS процесса без части буферов GPU. Размер
        весов приведён отдельно. Данные Ollama получены от её сервера.
      </p>
      <label className="permit">
        <input
          type="checkbox"
          id="multiple"
          checked={hub.allowMultiple}
          onChange={(e) => hub.permit(e.target.checked)}
        />{' '}
        Разрешить загрузку нескольких моделей в этой вкладке
      </label>
      <div className="actions">
        {hub.waiting && hub.allowMultiple && !m?.rows.some((r) => r.id === 'llama') && (
          <button
            onClick={() => {
              close()
              void hub.resume()
            }}
          >
            Продолжить загрузку
          </button>
        )}
        <button id="rescan" onClick={scan}>
          Обновить
        </button>
        <button id="releaseAll" disabled={!targets.length || m?.busy} onClick={() => release(targets)}>
          Выгрузить все
        </button>
      </div>
      <p id="memoryStatus" role="status">
        {scanError || report}
      </p>
    </Modal>
  )
}
