import { tr } from '../i18n'
import { useLayoutEffect, useRef } from 'react'
import type { DraftAttachment } from '../state/attachment'
import './attachment.css'

export function Attach({ pick, pdf, busy }: { pick: (file: File) => void; pdf: boolean; busy: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const title = pdf ? tr('Прикрепить фото, PDF или текст') : tr('Прикрепить фото или текст')
  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        id="chatAttachment"
        accept={
          'image/jpeg,image/png,image/webp,image/heic,image/heif,image/avif,text/plain,text/csv,text/markdown,.md' +
          (pdf ? ',application/pdf' : '')
        }
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) pick(file)
        }}
      />
      <button
        type="button"
        className="attach-media"
        disabled={busy}
        title={title}
        aria-label={title}
        onClick={() => input.current?.click()}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M4 12h16M12 4v16" />
        </svg>
      </button>
    </>
  )
}

export function AttachmentPreview({
  file,
  change,
}: {
  file: DraftAttachment
  change: (file?: DraftAttachment) => void
}) {
  const { name, content, thumbnail } = file
  const canvas = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    if (thumbnail) canvas.current?.getContext('2d')?.putImageData(thumbnail, 0, 0)
  }, [thumbnail])
  return (
    <div className="media-preview">
      {content?.kind === 'image' ? (
        <canvas ref={canvas} width="96" height="96" aria-label={tr('Миниатюра изображения')} />
      ) : (
        <b aria-hidden="true">{content ? (content.kind === 'pdf' ? 'PDF' : 'TXT') : '…'}</b>
      )}
      <div className="media-details">
        <strong title={name}>{name}</strong>
        <small>{content ? tr('Для одного вопроса · файл не сохранится') : tr('Подготовка файла…')}</small>
      </div>
      <button type="button" aria-label={tr('Убрать вложение')} onClick={() => change()}>
        ×
      </button>
      {content?.kind === 'pdf' && (
        <div className="media-pages">
          <label>
            {tr('Со страницы')}
            <input
              type="number"
              min={1}
              max={99999}
              inputMode="numeric"
              value={content.first || ''}
              onChange={(event) =>
                change({ name, content: { ...content, first: Number(event.target.value) } })
              }
            />
          </label>
          <select
            aria-label={tr('Количество страниц')}
            value={content.count}
            onChange={(event) => change({ name, content: { ...content, count: Number(event.target.value) } })}
          >
            <option value="1">{tr('1 страница')}</option>
            <option value="2">{tr('До 2 страниц')}</option>
            <option value="3">{tr('До 3 страниц')}</option>
          </select>
        </div>
      )}
    </div>
  )
}
