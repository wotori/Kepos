// Ekza owner picker, adapted from the pinned Ekza relay picker.mjs.
// The account, sharing, guest and encrypted transport modules are unchanged.
import { manager, guestChat, account, session } from '@RUNTIME@'
import { mobileConnection, ownerKey, matchOwner, remember, remembered } from '@SESSION@'

const mobile = matchMedia('(pointer: coarse), (max-width: 640px)').matches
const panel = document.querySelector('#devices')
const status = document.querySelector('#status')
const login = 'https://www.ekza.io/login?app=kepos'
let busy = false
function button(label, description, action, disabled = false) {
  const btn = document.createElement('button')
  const strong = document.createElement('strong')
  const span = document.createElement('span')
  strong.textContent = label
  span.textContent = description
  btn.disabled = disabled
  btn.append(strong, span)
  btn.onclick = action
  panel.append(btn)
}
function connectionStatus(state) {
  const bar = document.getElementById('reconnect')
  bar.hidden = state === 'ready'
  bar.querySelector('span').textContent =
    state === 'connecting' ? 'Возвращаем связь…' : 'Нет связи с компьютером'
  bar.querySelector('button').hidden = state !== 'offline'
}

async function choose(device, username) {
  if (busy) return
  busy = true
  panel.hidden = true
  status.textContent = 'Подключение к компьютеру…'
  try {
    if (mobile) {
      const key = await ownerKey(username, device)
      const transport = mobileConnection({
        device,
        key,
        account,
        session,
        onStatus: connectionStatus,
        onExit: () => location.replace('/'),
      })
      await transport.start()
      window.ekzaKepos = transport
      document.querySelector('#reconnect button').onclick = transport.resume
      document.addEventListener('visibilitychange', transport.resume)
      addEventListener('online', transport.resume)
      addEventListener('pageshow', transport.resume)
    } else {
      window.ekzaKepos = { ...await session(device, () => location.reload()), computer: device.label }
      const response = await window.ekzaKepos.request('/catalog', {}, AbortSignal.timeout(15000))
      if (!response.ok || !(await response.json()).models.length) throw Error()
    }
    document.querySelector('#picker').remove()
    document.getElementById('root').hidden = false
    await import(document.documentElement.dataset.entry)
  } catch {
    if (window.ekzaKepos) return window.ekzaKepos.leave()
    busy = false
    panel.hidden = false
    status.textContent = 'Компьютер недоступен. Проверьте подключение и повторите.'
  }
}
const manage = manager(panel, status, load)
async function load(restore = false) {
  if (busy) return
  busy = true
  manage.reset()
  panel.replaceChildren()
  try {
    const key = mobile && restore === true && remembered()
    if (key) status.textContent = 'Возвращаемся в Kepos…'
    const { username, devices, shared = [] } = await account('devices')
    document.querySelector('#identity').textContent = '@' + username
    const previous = await matchOwner({ username, devices }, key)
    if (key && !previous) remember(null)
    status.textContent = devices.length
      ? 'Выберите свой компьютер'
      : 'К этому аккаунту пока не подключён компьютер.'
    for (const device of devices) {
      button(
        device.label,
        (device.online ? 'В сети' : 'Не в сети') + '  ·  ' + device.model,
        () => choose(device, username),
        !device.online,
      )
      manage.settings(device)
    }
    manage.controls()
    for (const mode of ['friends', 'community']) {
      const group = shared.filter((d) => d.mode === mode)
      if (!group.length) continue
      manage.group(mode === 'friends' ? 'Компьютеры друзей' : 'Сообщество Kepos')
      for (const device of group)
        button(device.label, 'Чат без истории · ' + device.model, async () => {
          if (busy) return
          busy = true
          try {
            await guestChat(device, panel, status)
          } catch {
            status.textContent = 'Не удалось подключиться. Обновите список.'
          } finally {
            busy = false
          }
        })
    }
    button('Обновить список', '', () => load(true))
    if (previous?.online) {
      busy = false
      await choose(previous, username)
    }
  } catch (error) {
    if (error.status === 401) {
      if (mobile) remember(null)
      status.textContent = 'Войдите, чтобы увидеть свои компьютеры.'
      button('Войти через Ekza', 'Один аккаунт для Kepos, Space и Hub', () => location.assign(login))
    } else {
      status.textContent = 'Не удалось проверить вход.'
      button('Попробовать снова', '', () => load(true))
    }
  } finally {
    busy = false
  }
}
addEventListener('pageshow', (e) => {
  if (e.persisted && !window.ekzaKepos?.resume) location.reload()
})
load(true)
