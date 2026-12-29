// Only the owner process opens a browser with its session fragment. A second
// launcher can pass a bookmark, but never receives the authenticated URL.
import { createServer, createConnection } from 'node:net'
import { mkdirSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { localBookmark } from './links.mjs'
import { acceptChat, queueLimit } from './queue-link.mjs'
import { serveLive } from './live-link.mjs'
import { serveLibrary } from './library-api.mjs'

function endpoint(base) {
  return join(base, 'launcher', 'owner.sock')
}

// Existing owners accept only "open ". A distinct verb keeps a Rust request
// from opening a tab on a host that predates the mode check.
const command = (rust) => (rust === true ? 'rust ' : 'open ')

// Called only after acquiring the fixed TCP port. A previous unclean exit
// can leave the socket file behind. Never remove a regular file or symlink.
export async function listenForReopen(base, open, rust = false, submit, terminal) {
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
    let request = '',
      streaming = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      if (streaming) return socket.destroy()
      request += chunk
      if (rust === true && terminal && request.startsWith('live ')) {
        if (Buffer.byteLength(request) > queueLimit) return socket.destroy()
        if (!request.includes('\n')) return
        if (request.indexOf('\n') !== request.length - 1) return socket.destroy()
        streaming = true
        void serveLive(socket, request.slice(5, -1), terminal.live)
        return
      }
      const chat =
        rust === true &&
        ((submit && request.startsWith('chat ')) || (terminal?.library && request.startsWith('book ')))
      if (chat ? Buffer.byteLength(request) > queueLimit : request.length > 4101) socket.destroy()
    })
    socket.on('end', () => {
      if (streaming) return socket.destroy()
      const verb = request.slice(0, 5)
      const link = request.slice(5)
      if (!socket.destroyed && verb === 'book ' && rust === true && terminal?.library) {
        void serveLibrary(socket, link, terminal.library)
        return
      }
      if (!socket.destroyed && verb === 'chat ' && rust === true && submit) {
        if (link === '?' && terminal)
          return socket.end(JSON.stringify({ version: 1, live: 1, ...(terminal.library && { library: 1 }) }))
        if (link === 'models' && terminal) {
          socket.setTimeout(12000)
          void terminal
            .models()
            .then((models) => socket.end(JSON.stringify({ version: 1, models })))
            .catch(() => socket.destroy())
          return
        }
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
