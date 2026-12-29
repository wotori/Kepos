// Match offsets from the trusted relay against the original byte stream.
// The sandbox has neither the evidence pipe nor the terminal master. Only
// a fixed verdict can leave this adapter. No screen data enters a receipt.
import { withCore, CoreTransportError } from './core-transport.mjs'

const unsupported = {
  status: 'failed',
  detail: 'Не удалось прочитать кадры игры. Используйте компактное поле и обычные символы curses.',
}

export async function inspectScreen({ output, offsets }, signal) {
  const match = /^(\d{1,6}) (\d{1,6})\n$/.exec(offsets)
  if (!match)
    return {
      status: 'failed',
      detail: 'Игра завершилась до проверки клавиш D и Q. Ждите ввода в игровом цикле.',
    }
  const first = Number(match[1]),
    last = Number(match[2])
  if (!first || last < first || last > output.length || last > 32 * 1024) return unsupported
  let sample
  try {
    const decode = new TextDecoder('utf-8', { fatal: true })
    sample = {
      before: decode.decode(output.subarray(0, first)),
      after: decode.decode(output.subarray(first, last)),
    }
  } catch {
    return unsupported
  }
  signal?.throwIfAborted()
  const verdict = await withCore(signal, (request) => request({ type: 'compare_screen', sample }))
  signal?.throwIfAborted()
  switch (verdict.type) {
    case 'changed':
      return { status: 'ok', detail: 'После D изображение изменилось. После Q игра завершилась с кодом 0.' }
    case 'no_frame':
      return {
        status: 'failed',
        detail: 'Нужен видимый кадр до и после D. Вызовите refresh() после отрисовки.',
      }
    case 'unchanged':
      return { status: 'failed', detail: 'После D поле не изменилось. Проверьте ввод, движение и refresh().' }
    case 'unsupported':
      return unsupported
    default:
      throw new CoreTransportError()
  }
}
