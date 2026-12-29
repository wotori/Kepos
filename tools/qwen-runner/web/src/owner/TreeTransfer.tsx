import { tr } from '../i18n'
import { useMemo, useState } from 'react'
import {
  maxBytes,
  parseTree,
  stringifyTree,
  sceneSvg,
  treeScene,
  type TreeDocument,
  type TreeView,
} from '../../../tree/index'
import { describe } from '../api/transport'
import { Modal } from '../components/Modal'
import type { Threads } from '../state/threads'

type Props = { threads: Threads; id?: string; close: () => void; imported: () => void }

function download(doc: TreeDocument) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(new Blob([stringifyTree(doc)], { type: 'application/json' }))
  link.href = url
  link.download = 'kepos.tree.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

export function TreeTransfer({ threads, id, close, imported }: Props) {
  const [file, setFile] = useState<TreeDocument>()
  const [shareView, setShareView] = useState(false)
  // The built-in serializer emits only numeric geometry. Never insert markup from a file.
  const preview = useMemo(() => file && sceneSvg(treeScene(file)), [file])
  async function save(id: string) {
    const current = threads.mapViews.get(id)
    const active = threads.snapshot().chat
    const source =
      shareView && id !== active.id
        ? (await threads.api.call('/read', { id, branch: 'root' })).treeView
        : active.treeView
    const view: TreeView | undefined = shareView
      ? {
          layout: current?.layout ?? source?.layout ?? 'lines',
          structure: (current?.reflected ?? source?.structure === 'topics') ? 'topics' : 'original',
        }
      : undefined
    download(await threads.api.call('/tree/export', { id, view }))
  }
  const [busy, setBusy] = useState(false)
  const [error, report] = useState('')
  async function run(action: () => Promise<void>) {
    report('')
    setBusy(true)
    try {
      await action()
    } catch (e) {
      report(e instanceof SyntaxError ? tr('Не удалось прочитать JSON.') : describe(e))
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
      title={tr('Перенос дерева')}
      close={() => {
        if (!busy) close()
      }}
    >
      {id && !file && (
        <section>
          <h3>{threads.snapshot().chats.find((chat) => chat.id === id)?.label ?? tr('Выбранная беседа')}</h3>
          <p>
            {tr(
              'Файл содержит все ветки, вопросы, полные ответы, названия и цитаты. Перед отправкой проверьте личные данные. Личные заметки, имена моделей и настройки подключения в файл не попадут.',
            )}
          </p>
          <label className="share-view">
            <input
              type="checkbox"
              checked={shareView}
              disabled={busy}
              onChange={(e) => setShareView(e.target.checked)}
            />
            {tr('Включить тезисы, темы и вид дерева')}
          </label>
          <small>
            {shareView
              ? tr('v2 · Сохранённые тезисы, темы и выбранная форма 3D-дерева. Модель не запускается.')
              : tr('v1 · Только переписка и развилки. Совместимо с прежними версиями.')}
          </small>
          <button disabled={busy} onClick={() => void run(() => save(id))}>
            {tr('Скачать дерево JSON')}
          </button>
        </section>
      )}
      <section>
        <h3>{tr('Открыть копию')}</h3>
        <p>{tr('Выберите файл Kepos до 4 МиБ. Исходные беседы сохранятся.')}</p>
        <input
          type="file"
          aria-label={tr('Файл дерева')}
          disabled={busy}
          accept=".json,application/json"
          onChange={(e) => {
            const next = e.target.files?.[0]
            e.target.value = ''
            if (!next) return
            setFile(undefined)
            void run(async () => {
              if (next.size > maxBytes) throw Error(tr('Файл больше 4 МиБ.'))
              setFile(parseTree(await next.text()))
            })
          }}
        />
        {file && (
          <>
            <strong>{file.title}</strong>
            {preview && (
              <div
                className="transfer-preview"
                role="img"
                aria-label={tr('Предпросмотр дерева')}
                dangerouslySetInnerHTML={{ __html: preview }}
              />
            )}
            <small>
              {file.format}
              {file.view && (
                <>
                  {' '}
                  · {file.view.layout === 'lines' ? tr('Линии') : tr('Крона')} ·{' '}
                  {file.view.structure === 'topics' ? tr('После рефлексии') : tr('Оригинал')}
                  {' ' + tr('· Тезисов')} {file.turns.reduce((n, t) => n + (t.ideas?.length ?? 0), 0)}
                  {' ' + tr('· Тем')} {file.topics?.length ?? 0}
                </>
              )}
            </small>
            <details>
              <summary>
                {tr('Вопросов') + ' '}
                {file.turns.length}
                {' ' + tr('· Ответвлений') + ' '}
                {file.branches.length}
              </summary>
              <ol>
                {file.turns.map((t) => (
                  <li key={t.id}>{t.question}</li>
                ))}
              </ol>
            </details>
            <p>
              {tr(
                'Импорт не запустит модель. Когда вы продолжите беседу, модель получит контекст выбранной ветки. Открывайте файлы из доверенных источников.',
              )}
            </p>
            <button className="primary" disabled={busy} onClick={() => void run(() => load(file))}>
              {tr('Импортировать как новую беседу')}
            </button>
          </>
        )}
      </section>
      {error && <p role="alert">{error}</p>}
    </Modal>
  )
}
