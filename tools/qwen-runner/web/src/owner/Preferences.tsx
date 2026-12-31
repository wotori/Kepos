import { tr } from '../i18n'
import { useEffect, useState } from 'react'
import type { OwnerApi, Settings } from '../api/owner'
import type { Models } from './useModels'

type Props = { api: OwnerApi; hub: Models; close: () => void; memory: () => void }
export function Preferences({ api, hub, close, memory }: Props) {
  const { launcher } = hub
  function start(id: string) {
    close()
    void hub.choose(id)
  }
  const [settings, set] = useState<Settings>()
  const [roots, update] = useState('')
  const [status, report] = useState('')
  const [busy, wait] = useState(false)
  async function inspect(paths?: string[]) {
    wait(true)
    report(tr('Проверяю папки…'))
    try {
      const data = await api.call('/settings', { roots: paths })
      set(data)
      await hub.refresh()
      update(data.roots.join('\n'))
      report(
        [
          paths ? tr('Настройки сохранены.') : '',
          data.missing.length ? tr('Пропущено недоступных папок —') + ' ' + data.missing.length + '.' : '',
          data.limited ? tr('Достигнут лимит сканирования.') : '',
        ].join(' '),
      )
    } catch {
      report(tr('Проверьте пути. До 16 папок, по одной на строке.'))
    } finally {
      wait(false)
    }
  }
  useEffect(() => {
    void inspect()
  }, [])
  return (
    <>
      <strong>Ollama</strong>
      <p>
        {tr('Модели берутся из запущенной Ollama на порту 11434. Стандартный каталог весов —')}{' '}
        <code id="ollamaRoot">{settings?.ollama}</code>.
      </p>
      {launcher && (
        <div className="row model-preset">
          <div>
            <strong>{tr('Профиль запуска')}</strong>
            <div>{launcher.name}</div>
          </div>
          <button type="button" disabled={busy || !!hub.loading} onClick={() => start(launcher.id)}>
            {tr('Запустить')}
          </button>
        </div>
      )}
      <label htmlFor="roots">
        <strong>{tr('Папки llama.cpp · GGUF')}</strong>
      </label>
      <p>{tr('Укажите по одному пути на строке. Принимаются также пути, начинающиеся с ~/.')}</p>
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
          {tr('Сохранить и обновить')}
        </button>
        <button
          id="defaults"
          disabled={!settings || busy}
          onClick={() => update(settings!.defaults.join('\n'))}
        >
          {tr('По умолчанию')}
        </button>
      </div>
      <p id="folderStatus" role="status">
        {status}
      </p>
      <div className="row">
        <strong id="fileCount">
          {tr('Найдено моделей GGUF ·') + ' '}
          {settings?.models.length ?? 0}
        </strong>
        <button id="inspectRam" onClick={memory}>
          {tr('Модели в памяти')}
        </button>
      </div>
      <div id="files">
        {settings?.models.map((file) => {
          const entry = hub.models.find((m) => m.file === file.id || m.load === file.id)
          return (
            <button
              key={file.id}
              disabled={busy || !!hub.loading || !entry}
              onClick={() => entry && start(entry.id)}
            >
              {file.name}
              {entry && !entry.load && '  ' + tr('•  загружена')}
              <small>{file.path}</small>
            </button>
          )
        })}
      </div>
      <p>
        {tr(
          'Нажмите на файл, чтобы загрузить его в llama.cpp на порту 8080. Выгрузить работающую модель можно в панели «Память». Для Qwen с настроенным профилем запуска сохранится адаптер LoRA.',
        )}
      </p>
    </>
  )
}
