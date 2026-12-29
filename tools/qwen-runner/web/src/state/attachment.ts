import { tr } from '../i18n'
// Only the current request receives the attachment. Thumbnail pixels stay on the device.
export type Attachment =
  { kind: 'image' | 'text'; data: string } | { kind: 'pdf'; data: string; first: number; count: number }
export type DraftAttachment = { name: string; content?: Attachment; thumbnail?: ImageData }
const limit = 4 * 1024 * 1024

function encode(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(Error(tr('Не удалось открыть файл. Выберите его заново.')))
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(blob)
  })
}

async function photo(file: File) {
  if (file.size > 24 * 1024 * 1024) throw Error(tr('Выберите фото до 24 МБ.'))
  const bitmap = await createImageBitmap(file).catch(() => {
    throw Error(tr('Не удалось открыть фото. Выберите JPEG, PNG или WebP.'))
  })
  // Re-encode pixels only. Do not send EXIF location, camera metadata or the original file.
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error(tr('Уменьшите изображение и повторите.'))
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.92, 0.78]) {
      const jpeg = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', quality))
      if (jpeg && jpeg.size <= limit) {
        const side = Math.min(bitmap.width, bitmap.height)
        canvas.width = canvas.height = 96
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, 96, 96)
        ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 96, 96)
        return {
          content: { kind: 'image' as const, data: await encode(jpeg) },
          thumbnail: ctx.getImageData(0, 0, 96, 96),
        }
      }
    }
    throw Error(tr('Не удалось сжать изображение до 4 МБ.'))
  } finally {
    bitmap.close()
    canvas.width = 0
  }
}

export async function prepareAttachment(
  file: File,
  pdf: boolean,
): Promise<{ content: Attachment; thumbnail?: ImageData }> {
  if (!file.size) throw Error(tr('Файл пуст.'))
  if (
    /^image\/(jpeg|png|webp|heic|heif|avif)$/i.test(file.type) ||
    /\.(jpe?g|png|webp|heic|heif|avif)$/i.test(file.name)
  )
    return photo(file)
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    if (!pdf) throw Error(tr('Этот компьютер не поддерживает PDF. Прикрепите скриншот страницы.'))
    if (file.size > limit) throw Error(tr('PDF больше 4 МБ. Сохраните нужные страницы отдельно.'))
    return { content: { kind: 'pdf', data: await encode(file), first: 1, count: 3 } }
  }
  if (/\.(txt|md|csv)$/i.test(file.name) || file.type === 'text/plain') {
    if (file.size > 12288) throw Error(tr('Для текста предел 12 КБ. Выберите файл поменьше.'))
    return { content: { kind: 'text', data: await encode(file) } }
  }
  throw Error(tr('Выберите фото, PDF или текст в формате TXT, MD, CSV.'))
}

export function withAttachment(question: string, file?: DraftAttachment) {
  if (!file?.content) return question
  const { content, name } = file
  const pages =
    content.kind === 'pdf'
      ? ' ' +
        tr('· со стр.') +
        ' ' +
        content.first +
        (content.count > 1 ? tr(', до') + ' ' + content.count + ' ' + tr('стр.') : '')
      : ''
  return question + '\n\n📎 ' + name + pages
}
