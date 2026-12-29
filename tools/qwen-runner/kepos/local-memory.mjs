// OS observations and SIGTERM stay on the owner host. Rust receives neither
// PIDs nor user-supplied paths. No signal is inferred from a missing response.
import { totalmem } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectProcesses } from '../memory.mjs'
import { check, key, localCommand } from './local-command.mjs'

const { probe: checkMemoryBinary, request: run } = localCommand('memory')
export { checkMemoryBinary }

const errors = {
  stale: 'Список моделей изменился. Обновите его.',
  unverified: 'Не удалось подтвердить безопасную остановку. Используйте окно запуска модели.',
  busy: 'Модель занята. Дождитесь окончания работы.',
  unconfirmed: 'Ollama не подтвердила выгрузку.',
  pending: 'Выгрузка пока не подтверждена. Обновите список.',
}
const engines = {
  ollama: 'Ollama',
  llama: 'llama.cpp · 8080',
  starting: 'llama.cpp · запуск',
  other: 'llama.cpp · другой процесс',
}
const status = (value) => ['online', 'offline', 'unknown'].includes(value)
const bytes = (value) => value === null || (Number.isSafeInteger(value) && value > 0)

function display(row) {
  check(
    row &&
      key(row.key) &&
      typeof row.id === 'string' &&
      typeof row.name === 'string' &&
      bytes(row.bytes) &&
      bytes(row.weights),
  )
  check(Object.hasOwn(engines, row.engine) && (row.reason === null || Object.hasOwn(errors, row.reason)))
  const { id, key: version, name, engine, weights, reason } = row
  return {
    id,
    key: version,
    name,
    engine: engines[engine],
    bytes: row.bytes,
    ...(engine === 'llama' ? { weights } : {}),
    basis: engine === 'ollama' ? 'по данным Ollama' : 'RSS процесса',
    reason: reason === null ? '' : errors[reason],
  }
}

export function localMemory({
  inspect = inspectProcesses,
  terminate = (pid) => process.kill(pid, 'SIGTERM'),
  wait = delay,
  request = run,
} = {}) {
  async function observed() {
    try {
      return await inspect()
    } catch {
      return null
    }
  }
  async function read(command, observations = observed()) {
    const procs = await observations
    const processes =
      procs?.map(({ identity, name, listener, trusted, rss }) => ({
        identity,
        name,
        listener,
        trusted,
        rss,
      })) ?? null
    return request({ ...command, processes })
  }
  async function snapshot() {
    const reply = await read({ type: 'snapshot' })
    const state = reply?.state
    check(
      reply?.type === 'snapshot' &&
        Array.isArray(state?.rows) &&
        typeof state.processes === 'boolean' &&
        status(state.ollama) &&
        status(state.llama),
    )
    return {
      total: totalmem(),
      rows: state.rows.map(display),
      ollama: state.ollama,
      llama: state.llama,
      processes: state.processes,
    }
  }
  async function admission(model, purpose, allowMultiple) {
    const reply = await read({ type: 'admit', model, purpose, allow_multiple: allowMultiple === true })
    check(reply?.type === 'admission' && ['allow', 'confirm', 'occupied', 'defer'].includes(reply.decision))
    return reply.decision
  }
  async function release({ id, key: expected, confirm }) {
    if (confirm !== true || typeof id !== 'string' || !key(expected)) throw Error(errors.stale)
    const before = id === 'llama' ? await observed() : null
    const result = await read({ type: 'release', id, key: expected, confirm: true }, before)
    if (result?.type === 'refused') {
      check(Object.hasOwn(errors, result.reason))
      throw Error(errors[result.reason])
    }
    if (id.startsWith('ollama:')) {
      check(result?.type === 'released')
      return
    }
    check(id === 'llama' && result?.type === 'stop_llama' && key(result.identity))
    const original = before?.filter((p) => p.listener)
    if (original?.length !== 1 || !original[0].trusted || original[0].identity !== result.identity)
      throw Error(errors.stale)
    const listeners = (await observed())?.filter((p) => p.listener)
    const current = listeners?.[0]
    if (
      listeners?.length !== 1 ||
      !current.trusted ||
      current.identity !== result.identity ||
      current.pid !== original[0].pid ||
      !Number.isSafeInteger(current.pid) ||
      current.pid < 2
    )
      throw Error(errors.stale)
    terminate(current.pid)
    for (let i = 0; i < 20; i++) {
      await wait(250)
      const procs = await observed()
      if (procs && !procs.some((p) => p.identity === result.identity)) return
    }
    throw Error(errors.pending)
  }
  return { snapshot, admission, release }
}
