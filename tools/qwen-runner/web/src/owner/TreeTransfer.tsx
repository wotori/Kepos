import { useState } from 'react'
import { maxBytes, readTree, type TreeDocument } from '../../../tree/document.mjs'
import { describe } from '../api/transport'
import { Modal } from '../components/Modal'
import type { Threads } from '../state/threads'

type Props = { threads: Threads; id?: string; close: () => void; imported: () => void }

function download(doc: TreeDocument) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(new Blob([JSON.stringify(doc)], { type: 'application/json' }))
  link.href = url
  link.download = 'kepos.tree.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

export function TreeTransfer({ threads, id, close, imported }: Props) {
  const [file, setFile] = useState<TreeDocument>()
  const [busy, setBusy] = useState(false)
  const [error, report] = useState('')
  async function run(action: () => Promise<void>) {
    report('')
    setBusy(true)
    try {
      await action()
    } catch (e) {
      report(e instanceof SyntaxError ? 'Не удалось прочитать JSON.' : describe(e))
    } finally {
      setBusy(false)
    }
  }
  async function load(doc: TreeDocument) {
    const target = await threads.api.call('/tree/import', doc)
    await threads.refresh()
    await threads.open(target)
    close()
    imported()
  }
  return (
    <Modal
      id="treeTransfer"
      title="Перенос дерева"
      close={() => {
        if (!busy) close()
      }}
    >
      {id && !file && (
        <section>
          <h3>Текущая беседа</h3>
          <p>
            Файл содержит все ветки, вопросы, полные ответы, названия и цитаты. Перед отправкой проверьте
            личные данные. Заметки, тезисы и настройки останутся у вас.
          </p>
          <button
            disabled={busy}
            onClick={() => void run(async () => download(await threads.api.call('/tree/export', { id })))}
          >
            Скачать дерево JSON
          </button>
        </section>
      )}
      <section>
        <h3>Открыть копию</h3>
        <p>Выберите файл Kepos до 4 МиБ. Исходные беседы сохранятся.</p>
        <input
          type="file"
          aria-label="Файл дерева"
          disabled={busy}
          accept=".json,application/json"
          onChange={(e) => {
            const next = e.target.files?.[0]
            e.target.value = ''
            if (!next) return
            setFile(undefined)
            void run(async () => {
              if (next.size > maxBytes) throw Error('Файл больше 4 МиБ.')
              setFile(readTree(JSON.parse(await next.text())))
            })
          }}
        />
        {file && (
          <>
            <strong>{file.title}</strong>
            <details>
              <summary>
                Вопросов {file.turns.length} · Ответвлений {file.branches.length}
              </summary>
              <ol>
                {file.turns.map((t) => (
                  <li key={t.id}>{t.question}</li>
                ))}
              </ol>
            </details>
            <p>
              Импорт не запустит модель. Когда вы продолжите беседу, модель получит контекст выбранной ветки.
              Открывайте файлы из доверенных источников.
            </p>
            <button className="primary" disabled={busy} onClick={() => void run(() => load(file))}>
              Импортировать как новую беседу
            </button>
          </>
        )}
      </section>
      {error && <p role="alert">{error}</p>}
    </Modal>
  )
}
