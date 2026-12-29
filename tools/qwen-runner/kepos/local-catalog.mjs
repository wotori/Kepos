// Read-only catalog bridge. Only the owner's configured folders may reach
// scanLocal. Terminal clients receive ready descriptors via discoverLocal.
import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import { check, key, localCommand } from './local-command.mjs'

const { probe: checkCatalogBinary, request } = localCommand('catalog')
export { checkCatalogBinary }

export async function discoverLocal() {
  const reply = await request({ type: 'discover' })
  check(reply?.type === 'ready' && Array.isArray(reply.models) && reply.models.length <= 4097)
  return reply.models.map(({ id, name, file }) => {
    check(
      typeof id === 'string' &&
        /^(ollama:[\w./:-]{1,160}|llama:[a-f0-9]{24}:[^\x00-\x1f\x7f]{0,125})$/.test(id),
    )
    check(typeof name === 'string' && name.length <= 256 && !/[\x00-\x1f\x7f]/.test(name))
    check(file === undefined || (id.startsWith('llama:') && key(file)))
    return { id, name, ...(file ? { file } : {}) }
  })
}

export async function scanLocal(roots) {
  const reply = await request({ type: 'scan', roots })
  const scan = reply?.scan
  check(reply?.type === 'files' && scan && JSON.stringify(scan.roots) === JSON.stringify(roots))
  check(
    Array.isArray(scan.missing) &&
      scan.missing.every((path) => roots.includes(path)) &&
      typeof scan.limited === 'boolean',
  )
  check(Array.isArray(scan.models) && scan.models.length <= 150)
  for (const item of scan.models) {
    check(
      key(item?.id) &&
        typeof item.name === 'string' &&
        typeof item.path === 'string' &&
        isAbsolute(item.path) &&
        /\.gguf$/i.test(item.path),
    )
    check(createHash('sha256').update(item.path).digest('hex').slice(0, 24) === item.id)
    check(
      roots.some((root) => {
        const path = relative(root, item.path)
        return path && !isAbsolute(path) && path.split(sep).every((part) => !part.startsWith('.'))
      }),
    )
  }
  return scan
}
