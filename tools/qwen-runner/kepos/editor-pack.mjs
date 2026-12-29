// Owner-only startup configuration. Freeze a bounded copy before accepting
// work. No HTTP, chat, imported tree or model response selects a manifest.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { withCore } from './core-transport.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const limit = 8192

function snapshot(path) {
  const fd = openSync(resolve(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o022 || stat.size > limit)
      throw Error('pack')
    const bytes = Buffer.alloc(limit + 1)
    let used = 0
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null)
      if (!n) break
      used += n
    }
    if (used !== stat.size || used > limit) throw Error('pack')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used))
  } finally {
    closeSync(fd)
  }
}

async function validate(host, path) {
  try {
    const manifest = snapshot(path)
    const result = await host.withCore(undefined, (send) => send({ type: 'configure_skills', manifest }))
    if (result?.type !== 'skill_catalog' || result.scope !== 'draft' || result.version !== 1)
      throw Error('catalog')
    const ids = result.skills.filter((s) => s.limits).map((s) => s.id)
    if (!ids.length || ids.length > 8 || ids.some((id) => !/^read_[a-z0-9_]{1,35}$/.test(id)))
      throw Error('catalog')
    return { manifest, ids, result }
  } catch {
    throw Error('Не удалось подключить KEPOS_EDITOR_PACK. Проверьте формат и права файла.')
  }
}

export async function withEditorPack(host, path) {
  const { manifest, ids } = await validate(host, path)
  return Object.freeze({ ...host, editorPack: manifest, readerIds: Object.freeze(ids) })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { result } = await validate({ withCore }, process.env.KEPOS_EDITOR_PACK)
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
