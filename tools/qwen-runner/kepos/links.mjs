// A bookmark is an address within one owner's history. Never include the
// launch fragment, credentials, titles, message text or arbitrary options.
/** @typedef {{id:string,branch:string,turn?:string,side?:'question'|'answer'}} Bookmark */

/** @param {Bookmark} target */
export function bookmarkPath({ id, branch, turn, side }) {
  if (!id) return '/'
  const query = new URLSearchParams({ chat: id, branch })
  if (turn) {
    query.set('turn', turn)
    query.set('side', side ?? 'question')
  }
  return '/?' + query
}

/** @param {string} search @returns {Bookmark|undefined} */
export function readBookmark(search) {
  const query = new URLSearchParams(search)
  const id = query.get('chat')
  const branch = query.get('branch') ?? 'root'
  const turn = query.get('turn')
  const side = query.get('side') ?? 'question'
  const key = /^[a-zA-Z0-9_-]{1,64}$/
  if (!id || !/^[a-f0-9-]{36}$/.test(id) || !key.test(branch)) return
  if (turn !== null && !key.test(turn)) return
  if (side !== 'question' && side !== 'answer') return
  if (!turn && query.has('side')) return
  for (const name of query.keys()) {
    if (!['chat', 'branch', 'turn', 'side'].includes(name) || query.getAll(name).length !== 1) return
  }
  return turn ? { id, branch, turn, side } : { id, branch }
}

// A saved link may point at an old loopback port or another personal host.
// Use only its validated parameters. Never visit that host or reuse a token.
/** @param {string} input */
export function localBookmark(input) {
  let url
  try {
    url = new URL(input)
  } catch {
    return
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.pathname !== '/' ||
    url.hash ||
    url.username ||
    url.password
  )
    return
  return readBookmark(url.search)
}

// Special launchers (guest setup, math) may run alongside the owner.
export function ownerPort(view, override) {
  if (view) return 0
  if (override === undefined) return 8788
  const port = Number(override)
  if (!/^[0-9]+$/.test(override) || port < 1024 || port > 65535)
    throw Error('KEPOS_PORT должен быть от 1024 до 65535.')
  return port
}
export function launchAddress(session, link) {
  if (!link) return session
  const target = localBookmark(link)
  if (!target) throw Error('Нужна ссылка Kepos на беседу без ключа входа.')
  const { origin, hash } = new URL(session)
  return origin + bookmarkPath(target) + hash
}
