// Read-only compatibility layer for the one-time import of the original files.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function read(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('invalid')
    const value = JSON.parse(readFileSync(fd, 'utf8'))
    return { value, modified: Math.floor(stat.mtimeMs) }
  } finally {
    closeSync(fd)
  }
}

export function legacyProjects(dir) {
  try {
    return read(join(dir, 'projects')).value
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw Error('Не удалось прочитать прежний реестр проектов.')
  }
}

export function legacyChat(dir, name) {
  if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw Error('id')
  try {
    const { value: chat, modified } = read(join(dir, name))
    if (chat.id !== name.slice(0, -5) || !Array.isArray(chat.turns) || !chat.turns.length)
      throw Error('invalid')
    if (!Number.isFinite(chat.createdAt) || !Number.isFinite(new Date(chat.createdAt).getTime())) {
      chat.createdAt = modified
      chat.estimatedDate = true
    }
    chat.branches ??= []
    chat.notes ??= []
    if (!Array.isArray(chat.branches) || !Array.isArray(chat.notes)) throw Error('invalid')
    chat.turns.forEach((turn, i) => {
      if (typeof turn.question !== 'string' || typeof turn.answer !== 'string') throw Error('invalid')
      turn.id ??= 't' + i
      turn.branch ??= 'root'
    })
    return { chat, modified }
  } catch {
    throw Error('Не удалось перенести файл ' + name + '. Исходные файлы сохранены.')
  }
}
