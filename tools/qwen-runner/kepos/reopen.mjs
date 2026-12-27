// Only the owner process opens a browser with its session fragment. A second
// launcher can pass a bookmark, but never receives the authenticated URL.
import { createServer, createConnection } from 'node:net'
import { mkdirSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { localBookmark } from './links.mjs'

function endpoint(base) {
  return join(base, 'launcher', 'owner.sock')
}

// Called only after acquiring the fixed TCP port. A previous unclean exit
// can leave the socket file behind. Never remove a regular file or symlink.
export async function listenForReopen(base, open) {
  const dir = join(base, 'launcher')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw Error('Проверьте права на папку запуска Kepos.')
  const path = endpoint(base)
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path)
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(2000, () => socket.destroy())
    let request = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      request += chunk
      if (request.length > 4101) socket.destroy()
    })
    socket.on('end', () => {
      const link = request.slice(5)
      if (socket.destroyed || !request.startsWith('open ') || (link && !localBookmark(link)))
        return socket.destroy()
      try {
        open(link)
        socket.end('1')
      } catch {
        socket.destroy()
      }
    })
  })
  server.listen(path)
  await once(server, 'listening')
  return server
}

export function reopen(base, link = '') {
  if (link && (!localBookmark(link) || link.length > 4096))
    throw Error('Нужна ссылка Kepos на беседу без ключа входа.')
  return new Promise((resolve) => {
    const socket = createConnection(endpoint(base))
    socket.setTimeout(2000, () => socket.destroy())
    socket.once('connect', () => socket.end('open ' + link))
    socket.once('error', () => resolve(false))
    socket.once('data', (reply) => resolve(reply.toString() === '1'))
    socket.once('close', () => resolve(false))
  })
}
