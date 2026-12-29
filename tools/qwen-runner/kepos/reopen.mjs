// Only the owner process opens a browser with its session fragment. A second
// launcher can pass a bookmark, but never receives the authenticated URL.
import { createServer, createConnection } from 'node:net'
import { mkdirSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { localBookmark } from './links.mjs'
import { acceptChat, queueLimit } from './queue-link.mjs'

function endpoint(base) {
  return join(base, 'launcher', 'owner.sock')
}

// Existing owners accept only "open ". A distinct verb keeps a Rust request
// from opening a tab on a host that predates the mode check.
const command = (rust) => (rust === true ? 'rust ' : 'open ')

// Called only after acquiring the fixed TCP port. A previous unclean exit
// can leave the socket file behind. Never remove a regular file or symlink.
export async function listenForReopen(base, open, rust = false, submit) {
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
      const chat = rust === true && submit && request.startsWith('chat ')
      if (chat ? Buffer.byteLength(request) > queueLimit : request.length > 4101) socket.destroy()
    })
    socket.on('end', () => {
      const verb = request.slice(0, 5)
      const link = request.slice(5)
      if (!socket.destroyed && verb === 'chat ' && rust === true && submit) {
        void acceptChat(link, submit).then((value) => socket.end(JSON.stringify(value)))
        return
      }
      if (socket.destroyed || (verb !== 'open ' && verb !== 'rust ') || (link && !localBookmark(link)))
        return socket.destroy()
      if (verb !== command(rust)) return socket.end('0')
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

export function reopen(base, link = '', rust = false) {
  if (link && (!localBookmark(link) || link.length > 4096))
    throw Error('Нужна ссылка Kepos на беседу без ключа входа.')
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint(base))
    let connected = false
    let response
    socket.setTimeout(2000, () => socket.destroy())
    socket.once('connect', () => {
      connected = true
      socket.end(command(rust) + link)
    })
    socket.once('error', () => socket.destroy())
    socket.once('data', (reply) => {
      response = reply.toString()
      socket.destroy()
    })
    socket.once('close', () => {
      if (response === '1') return resolve(true)
      if (response === '0')
        return reject(
          Error('Kepos уже работает в другом режиме. Остановите его через Ctrl+C и повторите запуск.'),
        )
      // Older owners close the connection without a reply to "rust ".
      if (connected && rust)
        return reject(
          Error('Запущенный Kepos не подтвердил режим Rust. Остановите его через Ctrl+C и повторите запуск.'),
        )
      resolve(false)
    })
  })
}
