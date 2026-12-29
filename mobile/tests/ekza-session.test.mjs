import test from 'node:test'
import assert from 'node:assert/strict'
import {
  label,
  matchOwner,
  mobileConnection,
  ownerKey,
  pickerLanguage,
  remembered,
  selectLanguage,
} from '../ekza-session.mjs'

const device = { id: 'my-computer', online: true }
const account = { username: 'owner', devices: [device] }
const key = await ownerKey(account.username, device)

test('the picker shares the web language without changing remembered devices or requiring storage', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const values = new Map([['kepos.ekza.computer.v1', 'current']])
  globalThis.document = { documentElement: { lang: 'ru' } }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'zh-Hans-CN' } })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (name) => values.get(name),
      setItem: (name, value) => values.set(name, value),
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else delete globalThis.navigator
    delete globalThis.localStorage
    delete globalThis.document
  })
  assert.equal(pickerLanguage(), 'zh-CN')
  selectLanguage('ru')
  assert.equal(pickerLanguage(), 'ru')
  assert.equal(values.get('kepos.language'), 'ru')
  selectLanguage('unsupported')
  assert.equal(pickerLanguage(), 'ru')
  assert.equal(remembered(), 'current')
  delete globalThis.localStorage
  navigator.language = 'en-US'
  assert.equal(pickerLanguage(), 'ru')
  selectLanguage('zh-CN')
  assert.equal(document.documentElement.lang, 'zh-CN')
  assert.equal(label('Друзья', '好友'), '好友')
})

test('automatic selection matches only the same account and personal computer', async () => {
  assert.equal(await matchOwner(account, key), device)
  assert.equal(await matchOwner({ ...account, username: 'other' }, key), undefined)
  assert.equal(await matchOwner({ ...account, devices: [{ id: 'other' }], shared: [device] }, key), undefined)
  assert.equal(await matchOwner(account, null), undefined)
})

async function fixture(t) {
  const values = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (name) => values.get(name) ?? null,
      setItem: (name, value) => values.set(name, value),
      removeItem: (name) => values.delete(name),
    },
  })
  globalThis.document = { hidden: true }
  t.after(() => {
    delete globalThis.localStorage
    delete globalThis.document
  })
  const log = { sockets: 0, calls: [], owner: account, exited: false }
  const exit = () => {
    log.exited = true
  }
  const connection = mobileConnection({
    device,
    key,
    onExit: exit,
    onStatus: (status) => {
      log.status = status
    },
    account: async () => {
      if (log.error) throw log.error
      return log.owner
    },
    session: async (target, disconnect) => {
      assert.equal(target.id, device.id)
      log.sockets++
      log.drop = disconnect
      return {
        leave: exit,
        request: async (path) => {
          log.calls.push(path)
          if (path === '/catalog') return Response.json({ models: [device.model] })
          if (path === '/send') {
            disconnect()
            throw Error('Disconnected')
          }
          return Response.json({})
        },
      }
    },
  })
  await connection.start()
  assert.equal(remembered(), key)
  return { connection, log }
}

test('resume coalesces callbacks and requests, keeps drafts in the UI and never replays a send', async (t) => {
  const { connection, log } = await fixture(t)
  await assert.rejects(connection.request('/send', {}), /Disconnected/)
  assert.equal(log.sockets, 1)
  document.hidden = false
  connection.resume()
  connection.resume()
  await connection.request('/history', {})
  assert.equal(log.sockets, 2)
  assert.deepEqual(log.calls, ['/catalog', '/send', '/history'])
  assert.equal(log.status, 'ready')
  connection.leave()
  assert.equal(remembered(), null)
  assert.equal(log.exited, true)
  await assert.rejects(connection.request('/send', {}))
})

test('offline host is retryable, and revoked sessions return to the picker', async (t) => {
  const { connection, log } = await fixture(t)
  log.drop()
  log.owner = { ...account, devices: [{ ...device, online: false }] }
  await assert.rejects(connection.request('/history', {}))
  assert.equal(log.sockets, 1)
  assert.equal(log.status, 'offline')
  assert.equal(remembered(), key)
  log.owner = account
  await connection.request('/history', {})
  log.drop()
  log.error = Object.assign(Error('Expired'), { status: 401 })
  await assert.rejects(connection.request('/history', {}))
  assert.equal(log.sockets, 2)
  assert.equal(log.exited, true)
  assert.equal(remembered(), null)
})

test('a different account cannot reconnect a sleeping page or receive its draft', async (t) => {
  const { connection, log } = await fixture(t)
  log.drop()
  log.owner = { ...account, username: 'someone-else' }
  await assert.rejects(connection.request('/send', { text: 'draft' }))
  assert.equal(log.sockets, 1)
  assert.deepEqual(log.calls, ['/catalog'])
  assert.equal(log.exited, true)
  assert.equal(remembered(), null)
})
