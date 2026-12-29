// Ekza owner picker, adapted from the pinned Ekza relay picker.mjs.
// The two verified relay variants differ only in localized UI literals.
import {
  mobileConnection,
  ownerKey,
  matchOwner,
  remember,
  remembered,
  pickerLanguage,
  selectLanguage,
  label,
} from '@SESSION@'

const mobile = matchMedia('(pointer: coarse), (max-width: 640px)').matches
const panel = document.querySelector('#devices')
const status = document.querySelector('#status')
const language = document.querySelector('#language')
const identity = document.querySelector('#identity')
const login = 'https://www.ekza.io/login?app=kepos'
let busy = false
let relay, manage

// Only the selected locale is fetched. The picker stylesheet hides the
// language control in detail forms and temporary chats, preserving drafts.
async function initialize(restore) {
  language.disabled = true
  const zh = language.value === 'zh-CN'
  identity.textContent = label('Аккаунт ↗', '账户 ↗')
  language.setAttribute('aria-label', label('Язык', '语言'))
  document.querySelector('#privacy').textContent = label(
    'Личная библиотека остаётся на вашем компьютере. Друзьям и сообществу доступен только временный чат.',
    '个人对话库保存在您的电脑上。好友和社区成员只能使用临时对话。',
  )
  status.textContent = label('Проверяем вход…', '正在检查登录状态…')
  panel.replaceChildren()
  try {
    relay = await import(zh ? '@ZH_RUNTIME@' : '@RUNTIME@')
    manage = relay.manager(panel, status, load)
    await load(restore)
  } catch {
    status.textContent = label('Не удалось открыть Ekza.', '无法打开 Ekza。')
    button(label('Попробовать снова', '重试'), '', () => location.reload())
  } finally {
    language.disabled = false
  }
}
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
    state === 'connecting'
      ? label('Возвращаем связь…', '正在重新连接…')
      : label('Нет связи с компьютером', '无法连接电脑')
  bar.querySelector('button').textContent = label('Повторить', '重试')
  bar.querySelector('button').hidden = state !== 'offline'
}

async function choose(device, username) {
  if (busy) return
  busy = true
  panel.hidden = true
  status.textContent = label('Подключение к компьютеру…', '正在连接电脑…')
  const { account, session } = relay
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
      window.ekzaKepos = { ...(await session(device, () => location.reload())), computer: device.label }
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
    status.textContent = label(
      'Компьютер недоступен. Проверьте подключение и повторите.',
      '电脑不可用。请检查连接后重试。',
    )
  }
}
async function load(restore = false) {
  if (busy) return
  busy = true
  manage.reset()
  panel.replaceChildren()
  try {
    const key = mobile && restore === true && remembered()
    if (key) status.textContent = label('Возвращаемся в Kepos…', '正在返回 Kepos…')
    const { username, devices, shared = [] } = await relay.account('devices')
    identity.textContent = '@' + username
    const previous = await matchOwner({ username, devices }, key)
    if (key && !previous) remember(null)
    status.textContent = devices.length
      ? label('Выберите свой компьютер', '选择您的电脑')
      : label('К этому аккаунту пока не подключён компьютер.', '此账户尚未连接电脑。')
    for (const device of devices) {
      button(
        device.label,
        (device.online ? label('В сети', '在线') : label('Не в сети', '离线')) + '  ·  ' + device.model,
        () => choose(device, username),
        !device.online,
      )
      manage.settings(device)
    }
    manage.controls()
    for (const mode of ['friends', 'community']) {
      const group = shared.filter((d) => d.mode === mode)
      if (!group.length) continue
      manage.group(
        mode === 'friends'
          ? label('Компьютеры друзей', '好友的电脑')
          : label('Сообщество Kepos', 'Kepos 社区'),
      )
      for (const device of group)
        button(device.label, label('Чат без истории · ', '临时对话 · ') + device.model, async () => {
          if (busy) return
          busy = true
          try {
            await relay.guestChat(device, panel, status)
          } catch {
            status.textContent = label('Не удалось подключиться. Обновите список.', '连接失败。请刷新列表。')
          } finally {
            busy = false
          }
        })
    }
    button(label('Обновить список', '刷新列表'), '', () => load(true))
    if (previous?.online) {
      busy = false
      await choose(previous, username)
    }
  } catch (error) {
    if (error.status === 401) {
      if (mobile) remember(null)
      status.textContent = label('Войдите, чтобы увидеть свои компьютеры.', '登录后即可查看您的电脑。')
      button(
        label('Войти через Ekza', '使用 Ekza 登录'),
        label('Один аккаунт для Kepos, Space и Hub', '一个账户即可使用 Kepos、Space 和 Hub'),
        () => location.assign(login),
      )
    } else {
      status.textContent = label('Не удалось проверить вход.', '无法验证登录状态。')
      button(label('Попробовать снова', '重试'), '', () => load(true))
    }
  } finally {
    busy = false
  }
}
addEventListener('pageshow', (e) => {
  if (e.persisted && !window.ekzaKepos?.resume) location.reload()
})
language.value = document.documentElement.lang = pickerLanguage()
language.onchange = () => {
  if (busy || panel.closest('section').classList.contains('detail')) {
    language.value = document.documentElement.lang
    return
  }
  selectLanguage(language.value)
  void initialize(false)
}
void initialize(true)
