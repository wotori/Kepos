import { useEffect, useState } from 'react'
import type { OwnerApi, Settings } from '../api/owner'
import { describe } from '../api/transport'
import { Modal } from '../components/Modal'
import type { Models } from './useModels'

type Props = { api: OwnerApi; hub: Models; close: () => void; memory: () => void }
export function Preferences({ api, hub, close, memory }: Props) {
  const [settings, set] = useState<Settings>()
  const [roots, update] = useState('')
  const [status, report] = useState('')
  const [busy, wait] = useState(false)
  async function inspect(paths?: string[]) {
    wait(true)
    report('Проверяю папки…')
    try {
      const data = await api.call('/settings', { roots: paths })
      set(data)
      update(data.roots.join('\n'))
      report(
        [
          paths ? 'Настройки сохранены.' : '',
          data.missing.length ? 'Пропущено недоступных папок — ' + data.missing.length + '.' : '',
          data.limited ? 'Достигнут лимит сканирования.' : '',
        ].join(' '),
      )
    } catch {
      report('Проверьте пути. До 16 папок, по одной на строке.')
    } finally {
      wait(false)
    }
  }
  useEffect(() => {
    void inspect()
  }, [])
  async function load(id: string, active: boolean) {
    if (active) {
      hub.select('llama')
      close()
      return
    }
    try {
      if (await hub.load(id)) close()
    } catch (error) {
      report(describe(error))
    }
  }
  return (
    <Modal id="preferences" title="Локальные модели" close={close}>
      <strong>Ollama</strong>
      <p>
        Модели берутся из запущенной Ollama на порту 11434. Стандартный каталог весов —{' '}
        <code id="ollamaRoot">{settings?.ollama}</code>.
      </p>
      <label htmlFor="roots">
        <strong>Папки llama.cpp · GGUF</strong>
      </label>
      <p>Укажите по одному пути на строке. Принимаются также пути, начинающиеся с ~/.</p>
      <textarea
        rows={4}
        id="roots"
        spellCheck={false}
        disabled={busy}
        value={roots}
        onChange={(e) => update(e.target.value)}
      />
      <div className="row">
        <button
          id="save"
          disabled={busy}
          onClick={() =>
            inspect(
              roots
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
        >
          Сохранить и обновить
        </button>
        <button
          id="defaults"
          disabled={!settings || busy}
          onClick={() => update(settings!.defaults.join('\n'))}
        >
          По умолчанию
        </button>
      </div>
      <p id="folderStatus" role="status">
        {status}
      </p>
      <div className="row">
        <strong id="fileCount">Найдено моделей GGUF · {settings?.models.length ?? 0}</strong>
        <button id="inspectRam" onClick={memory}>
          Модели в памяти
        </button>
      </div>
      <div id="files">
        {settings?.models.map((file) => {
          const active = hub.models.some((m) => m.id === 'llama' && m.name.endsWith(' · ' + file.name))
          return (
            <button key={file.id} disabled={busy || hub.loading} onClick={() => load(file.id, active)}>
              {file.name}
              {active && '  •  загружена'}
              <small>{file.path}</small>
            </button>
          )
        })}
      </div>
      <p>
        Нажмите на файл, чтобы загрузить его в llama.cpp на порту 8080. Выгрузить работающую модель можно в
        панели «Память». Для моделей с адаптером используйте их штатный запуск.
      </p>
    </Modal>
  )
}
