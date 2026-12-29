// Compare in an ephemeral Rust session. Only a boolean observation reaches
// the controller. No program output enters the repair prompt, events or log.
import { withCore, CoreTransportError } from './core-transport.mjs'

const mismatch = 'Вывод не совпал с ожидаемой строкой. Проверьте вычисление и уберите лишние строки.'

export async function inspectOutput(expected, stdout, signal) {
  signal.throwIfAborted()
  if (!Buffer.isBuffer(stdout)) throw new CoreTransportError()
  if (stdout.length > 4096) return { status: 'failed', detail: mismatch }
  let actual
  try {
    actual = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout)
  } catch {
    return { status: 'failed', detail: 'Программа должна выводить текст в UTF-8.' }
  }
  const sample = { expected, actual }
  const verdict = await withCore(signal, (send) => send({ type: 'compare_output', sample }))
  signal.throwIfAborted()
  if (verdict.type === 'output_mismatch') return { status: 'failed', detail: mismatch }
  // An untrusted reply cannot upgrade different bytes to a pass.
  if (
    verdict.type !== 'output_matched' ||
    !(actual === expected || actual === expected + '\n' || actual === expected + '\r\n')
  )
    throw new CoreTransportError()
  return { status: 'ok', detail: 'Вывод совпал с ожидаемой строкой. Код завершения 0.' }
}
