// Mobile remembers only a selector for an owner's computer. A match never
// grants access. Hub still checks the account and issues each socket ticket.
const last = 'kepos.ekza.computer.v1'
const languageKey = 'kepos.language'

export function pickerLanguage() {
  try {
    const stored = localStorage.getItem(languageKey)
    if (stored === 'ru' || stored === 'zh-CN') return stored
  } catch {
    // Private mode still supports an in-page choice.
  }
  return /^zh(?:-|$)/i.test(globalThis.navigator?.language ?? '') ? 'zh-CN' : 'ru'
}

export function selectLanguage(language) {
  if (language !== 'ru' && language !== 'zh-CN') return
  document.documentElement.lang = language
  try {
    localStorage.setItem(languageKey, language)
  } catch {
    // Sessions and device selection never depend on language storage.
  }
}

export const label = (ru, zh) => (globalThis.document?.documentElement?.lang === 'zh-CN' ? zh : ru)

export function remembered() {
  try {
    return localStorage.getItem(last)
  } catch {
    return null
  }
}
export function remember(key) {
  try {
    if (key) localStorage.setItem(last, key)
    else localStorage.removeItem(last)
  } catch {
    // Private browsing may disable storage. Live connections still work.
  }
}

export async function ownerKey(username, device) {
  if (!username || !device.id || !crypto.subtle) return null
  const data = new TextEncoder().encode(JSON.stringify([username, device.id]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function matchOwner({ username, devices }, key) {
  if (!key) return
  for (const device of devices) {
    if ((await ownerKey(username, device)) === key) return device
  }
}

// Keep a stable transport for the mounted chat. Reconnection is single-flight.
// The old socket rejects its outstanding requests. Never replay a send/write.
export function mobileConnection({ device, key, account, session, onStatus, onExit }) {
  let peer, connecting
  let closed = false
  let started = false

  function leave() {
    if (closed) return
    closed = true
    if (remembered() === key) remember(null)
    if (peer) peer.leave()
    else onExit()
  }

  async function connect() {
    if (started) {
      onStatus('connecting')
      const owner = await account('devices')
      const target = key ? await matchOwner(owner, key) : undefined
      if (!target || closed) {
        leave()
        throw Error(label('Компьютер больше недоступен.', '无法再访问这台电脑。'))
      }
      if (!target.online) throw Error(label('Компьютер не в сети.', '电脑已离线。'))
    }
    const next = await session(device, () => {
      if (closed || peer !== next) return
      peer = undefined
      if (started) resume()
    })
    if (closed) return next.leave()
    peer = next
    if (!started) {
      const response = await peer.request('/catalog', {}, AbortSignal.timeout(15000))
      if (!response.ok || !(await response.json()).models.length || peer !== next) {
        throw Error(label('Нет доступных моделей.', '没有可用模型。'))
      }
      started = true
      remember(key)
    }
    onStatus('ready')
    return next
  }

  function ensure() {
    if (closed) return Promise.reject(Error(label('Соединение закрыто.', '连接已关闭。')))
    if (connecting) return connecting
    if (peer) return Promise.resolve(peer)
    connecting = connect()
      .catch((error) => {
        if (error.status === 401 || error.status === 403 || peer) leave()
        else if (started && !closed) onStatus('offline')
        throw error
      })
      .finally(() => {
        connecting = undefined
      })
    return connecting
  }

  function resume() {
    if (started && !closed && !peer && !document.hidden && navigator.onLine !== false) {
      void ensure().catch(() => {})
    } else if (started && !closed && !peer) onStatus('offline')
  }

  return {
    resumeKey: key,
    computer: device.label,
    start: ensure,
    resume,
    leave,
    async request(path, data, signal) {
      signal?.throwIfAborted()
      const current = await ensure()
      signal?.throwIfAborted()
      if (closed || !current) throw Error(label('Соединение закрыто.', '连接已关闭。'))
      return current.request(path, data, signal)
    },
  }
}
