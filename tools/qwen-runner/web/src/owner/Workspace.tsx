import { tr } from '../i18n'
import { requestedFile } from '../../../client/file-request.mjs'
import { useEffect, useState } from 'react'
import { CopyCommand } from '../components/CopyAnswer'
import { Modal } from '../components/Modal'
import type { WorkingFile, Target } from '../api/owner'
import type { Threads } from '../state/threads'
import { describe } from '../api/transport'
import type { Snippet } from '../markdown/CodeBlock'
import './workspace.css'

const filenames = new Map(
  Object.entries({
    html: 'index.html',
    javascript: 'main.js',
    js: 'main.js',
    python: 'main.py',
    py: 'main.py',
    typescript: 'main.ts',
    ts: 'main.ts',
    css: 'style.css',
    json: 'data.json',
    markdown: 'README.md',
    sql: 'query.sql',
    bash: 'script.sh',
    rust: 'main.rs',
    cpp: 'main.cpp',
    go: 'main.go',
  }),
)
export function FileTool({
  editIcon,
  file,
  open,
  detach,
  busy,
  chatOnly,
}: {
  editIcon?: boolean
  file?: WorkingFile
  chatOnly?: boolean
  open: () => void
  detach: () => void
  busy: boolean
}) {
  if (!file)
    return (
      <button
        type="button"
        className="file-open"
        aria-label={tr('Файл')}
        title={tr('Ручная правка файла с подтверждением')}
        disabled={busy}
        onClick={open}
      >
        <svg
          viewBox="0 0 24 24"
          width="22"
          height="22"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d={editIcon ? 'M4 16l12-12 4 4L8 20H4zM13 7l4 4' : 'M4 12h16M12 4v16'} />
        </svg>
      </button>
    )
  return (
    <div className="file-active">
      {(!file.managed || chatOnly) && (
        <div className="file-use">
          {file.managed
            ? tr('Файл не передаётся в чат')
            : tr('Ручная правка · файл получит модель, запись после подтверждения')}
        </div>
      )}
      <div className="file-chip">
        <button type="button" onClick={open} disabled={busy} title={file.name}>
          <strong>{file.name}</strong>
          <span>
            {file.proposal
              ? tr('Проверить изменения')
              : file.managed
                ? tr('Открыть файл')
                : file.version
                  ? tr('Файл подключён')
                  : tr('Новый файл')}
          </span>
        </button>
        <button
          type="button"
          aria-label={tr('Отключить файл')}
          title={tr('Отключить файл')}
          onClick={detach}
          disabled={busy}
        >
          ×
        </button>
      </div>
      {file.managed && file.command && (
        <div className="file-command">
          <span>{tr('Запуск в терминале')}</span>
          <code dir="ltr">{file.command}</code>
          <CopyCommand key={file.command} text={file.command} />
        </div>
      )}
    </div>
  )
}

type Props = { target: Target; threads: Threads; file?: WorkingFile; snippet?: Snippet; close: () => void }
export function FileDialog({ target, threads, file, snippet, close }: Props) {
  const [name, rename] = useState<string>(() => {
    if (file) return file.name
    if (!snippet) return 'index.html'
    const question = threads.snapshot().chat.turns.find((turn) => turn.id === snippet.turn)?.question
    return (question && requestedFile(question)) || filenames.get(snippet.language) || 'example.txt'
  })
  const [current, select] = useState(file)
  const [names, list] = useState<string[]>([])
  const [path, setPath] = useState('')
  const [busy, wait] = useState(!!target.id)
  const [error, fail] = useState('')
  const [saved, done] = useState(false)
  const [original, compare] = useState(false)
  const { id, branch } = target
  const { api } = threads
  const source = saved ? undefined : (snippet?.source ?? current?.proposal)
  const changed = source !== undefined
  const existing = current?.version != null
  const filename = existing ? current!.name : name.trim()
  const home = filename.includes('/')
  useEffect(() => {
    if (!id) return
    let cancelled = false
    void api
      .call('/files', { id, branch, action: 'list' })
      .then(async (data) => {
        if (cancelled) return
        list(data.names ?? [])
        setPath(data.path ?? '')
        if (file?.managed) {
          const current = await api.call('/files', { id, branch, action: 'read', name: file.name })
          if (!cancelled) select(current.file)
        }
      })
      .catch((e) => {
        if (!cancelled) fail(describe(e))
      })
      .finally(() => {
        if (!cancelled) wait(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, id, branch, file])
  async function run(task: () => Promise<void>) {
    wait(true)
    fail('')
    try {
      await task()
    } catch (e) {
      fail(describe(e))
    } finally {
      wait(false)
    }
  }
  function choose(value: string) {
    compare(false)
    done(false)
    fail('')
    if (!value) {
      select(undefined)
      return
    }
    void run(async () => {
      const { file } = await api.call('/files', { id, branch, action: 'read', name: value })
      select(file)
    })
  }
  function apply() {
    void run(async () => {
      const result = changed
        ? await api.call('/files', {
            id,
            branch,
            action: 'save',
            confirm: true,
            confirmHome: home ? filename : undefined,
            name: filename,
            version: current?.version ?? null,
            source,
          })
        : existing
          ? { file: current }
          : await api.call('/files', { id, branch, action: 'open', name: filename, version: null })
      if (!result.file) throw Error(tr('Не удалось открыть файл.'))
      const active = threads.snapshot().chat
      if (active.id !== id || active.branch !== branch) return
      threads.attach(result.file)
      if (!changed) {
        close()
        return
      }
      select(result.file)
      list((old) => (old.includes(filename) ? old : [...old, filename]))
      compare(false)
      done(true)
    })
  }
  return (
    <Modal
      id="workFile"
      title={
        saved
          ? tr('Файл сохранён')
          : changed
            ? tr('Проверьте перед сохранением')
            : existing
              ? tr('Файл этой ветки')
              : tr('Создать файл с моделью')
      }
      close={close}
    >
      {!saved && (
        <>
          <p className="file-intro">
            {changed
              ? existing
                ? tr('После сохранения этот вариант заменит содержимое файла. Сравните обе версии ниже.')
                : home
                  ? tr(
                      'Проверьте код перед записью в домашнюю папку. Если такое имя уже занято, Kepos ничего не заменит.',
                    )
                  : tr(
                      'Проверьте код и имя. Для домашней папки укажите ~/имя.py, для папки ветки — только имя.',
                    )
              : file?.managed
                ? tr(
                    'Файл создан агентом в этой ветке. Можно попросить исправить его или проверить запуск прямо в чате.',
                  )
                : existing
                  ? tr(
                      'Опишите в чате, что исправить. Пока файл подключён, модель получает его текст с каждым запросом и может предложить новую версию.',
                    )
                  : tr(
                      'Здесь можно подключить файл для ручной проверки изменений. Чтобы Kepos сам создал и проверил программу, просто опишите задачу в чате.',
                    )}
          </p>
          {!changed && !existing && (
            <div className="file-example">
              <span>{tr('Пример для index.html')}</span>
              {tr(
                '«Сделай страницу с таймером на 25 минут». После сохранения можно попросить «Добавь кнопку паузы».',
              )}
            </div>
          )}
          {!file?.managed && (
            <details className="file-info">
              <summary>{tr('Что видит модель и где хранится файл?')}</summary>
              <p>
                {tr(
                  'Пока файл подключён, с каждым запросом в этой ветке модель получает его текущий текст. Можно подключить один файл до 16 384 символов. Крестик рядом с именем отключит его.',
                )}
              </p>
              <p>
                {tr(
                  'Без пути файл хранится в папке ветки. Для записи по своему пути укажите существующую папку, например ~/Desktop/example.py. Такой файл можно редактировать до перезапуска сервера. Файлы остаются на диске после удаления чата. В ручном режиме Kepos не запускает код.',
                )}
              </p>
            </details>
          )}
        </>
      )}
      {!file?.managed && !saved && !current?.proposal && names.length > 0 && (
        <select
          aria-label={tr('Файлы ветки')}
          disabled={busy}
          value={current?.version ? current.name : ''}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">{tr('Новый файл')}</option>
          {names.map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      )}
      {current && existing ? (
        <strong className="file-name">{current.name}</strong>
      ) : (
        <label>
          {tr('Имя нового файла')}
          <input
            data-focus
            aria-label={tr('Имя нового файла')}
            value={name}
            onFocus={(e) => e.currentTarget.select()}
            maxLength={512}
            disabled={busy}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
      )}
      {changed && existing && (
        <div className="file-tabs">
          <button aria-pressed={original} onClick={() => compare(true)}>
            {tr('Было')}
          </button>
          <button aria-pressed={!original} onClick={() => compare(false)}>
            {tr('Предложение')}
          </button>
        </div>
      )}
      {(changed || existing) && <pre>{original || !changed ? current?.source : source}</pre>}
      {path && !home && (
        <details>
          <summary>{tr('Папка ветки')}</summary>
          <small>{path}</small>
        </details>
      )}
      {saved && (
        <p role="status">
          {home
            ? tr('Файл в домашней папке. До перезапуска сервера можно продолжать правки в этой ветке.')
            : tr('Можно вернуться в чат и описать, что исправить. Модель получит свежую версию.')}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        {existing && (
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await api.call('/files', { id, branch, action: 'show', name: filename })
              })
            }
          >
            {tr('Показать папку')}
          </button>
        )}
        {!file?.managed && existing && current && !snippet && !saved && (!changed || error) && (
          <button disabled={busy} onClick={() => choose(current.name)}>
            {tr('Перечитать с диска')}
          </button>
        )}
        {error && current?.proposal && !threads.snapshot().draft && (
          <button
            disabled={busy}
            onClick={() => {
              threads.prefill(tr('Исправь предыдущий вариант файла') + ' ' + current.name + '. ' + error)
              close()
            }}
          >
            {tr('Уточнить в чате')}
          </button>
        )}
        {saved || (file?.managed && !snippet) ? (
          <button className="primary" onClick={close}>
            {tr('Продолжить в чате')}
          </button>
        ) : (
          <button
            className="primary"
            disabled={busy || (!existing && !name.trim()) || original}
            onClick={apply}
          >
            {changed
              ? existing
                ? tr('Сохранить изменения')
                : home
                  ? tr('Создать в домашней папке')
                  : tr('Создать файл')
              : existing
                ? tr('Подключить файл')
                : tr('Продолжить в чате')}
          </button>
        )}
      </div>
    </Modal>
  )
}
