import { LanguagePicker } from '../i18n/LanguagePicker'
import { tr, useLanguage, locale } from '../i18n'
import { useFollowStream } from '../components/useFollowStream'
import type { ReplyLength } from '../../../client/prompt.mjs'
import { useState, useRef, useEffect, useLayoutEffect, memo } from 'react'
import { createRoot } from 'react-dom/client'
import { CopyAnswer } from '../components/CopyAnswer'
import { Composer } from '../components/Composer'
import { describe, readAnswer } from '../api/transport'
import { Markdown, Streaming } from '../markdown/Markdown'
import { Answer } from '../state/answer'
import { guestClient, type Pair, type Session } from './client'
import '../style.css'
import './style.css'

const client = guestClient()
const Exchange = memo(function Exchange({
  pair,
  live,
  pending,
}: {
  pair: Pair
  live?: Answer
  pending?: boolean
}) {
  useLanguage()
  return (
    <>
      <article className="user">
        <div className="wrap">
          <div className="content">{pair.question}</div>
        </div>
      </article>
      <article className="answer">
        <div className="wrap">
          <div className="content">
            {live ? <Streaming answer={live} /> : <Markdown text={pair.answer} />}
          </div>
          {!pending && <CopyAnswer text={pair.answer} />}
        </div>
      </article>
    </>
  )
})

function Guest() {
  useLanguage()
  const [session, setSession] = useState<Session>()
  const [pending, setPending] = useState<{ pair: Pair; answer?: Answer }>()
  const [replyLength, setReplyLength] = useState<ReplyLength>('auto')
  const [draft, change] = useState('')
  const [notice, notify] = useState('')
  const [working, setWorking] = useState(false)
  const [expired, setExpired] = useState(false)
  const controller = useRef<AbortController>(null)
  const feed = useRef<HTMLElement>(null)

  useFollowStream(feed, pending?.answer)
  async function connect() {
    setWorking(true)
    try {
      setSession(await client.connect())
      notify('')
    } catch (error) {
      notify(describe(error))
    } finally {
      setWorking(false)
    }
  }
  useEffect(() => {
    if (!client.invited) void connect()
  }, [])
  useEffect(() => {
    if (!session) return
    const timer = setTimeout(
      () => {
        client.expire()
        controller.current?.abort()
        setExpired(true)
      },
      Math.max(0, session.expires - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [session?.expires])
  useLayoutEffect(() => {
    const host = feed.current!
    if (session) host.scrollTop = host.scrollHeight
  }, [!!session])
  useLayoutEffect(() => {
    const host = feed.current!
    if (pending?.answer) host.scrollTop = host.scrollHeight
  }, [pending?.answer])

  async function send() {
    const question = draft.trim()
    if (!session || controller.current || !question) return
    const control = (controller.current = new AbortController())
    const live = new Answer()
    setWorking(true)
    notify(tr('Отправляю…'))
    try {
      const response = await client.send(question, replyLength, control.signal)
      change((value) => (value.trim() === question ? '' : value))
      setPending({ pair: { question, answer: '' }, answer: live })
      notify('')
      const { answer } = await readAnswer(response, live.append)
      setSession({ ...session, turns: [...session.turns, { question, answer }].slice(-12) })
      setPending(undefined)
    } catch (error) {
      const text = live.snapshot()
      if (text) setPending({ pair: { question, answer: text + ' ' + tr('[прервано]') } })
      else setPending(undefined)
      change((value) => value || question)
      notify(control.signal.aborted ? tr('Ответ остановлен.') : describe(error))
    } finally {
      live.finish()
      controller.current = null
      setWorking(false)
    }
  }
  async function reset() {
    if (!session || !confirm(tr('Очистить гостевую беседу?'))) return
    setWorking(true)
    try {
      await client.clear()
      setSession({ ...session, turns: [] })
      setPending(undefined)
      notify('')
    } catch (error) {
      notify(describe(error))
    } finally {
      setWorking(false)
    }
  }
  const until = session
    ? tr('До') +
      ' ' +
      new Date(session.expires).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
    : tr('ГОСТЬ')
  return (
    <main>
      <header>
        <div className="brand">
          <span className="kepos-mark" aria-hidden />
          <span className="wordmark">Kepos</span>
        </div>
        <LanguagePicker compact />
        <small id="until">{expired ? tr('СЕАНС ЗАВЕРШЁН') : until}</small>
        {session && (
          <button id="reset" disabled={working || expired} onClick={reset}>
            {tr('Очистить')}
          </button>
        )}
      </header>
      <section id="feed" ref={feed} tabIndex={0} aria-label={tr('Беседа')}>
        {!session?.turns.length && !pending && (
          <div id="empty">
            <span className="kepos-mark" aria-hidden />
            <h1>{session ? tr('Что обсудим?') : tr('Гостевой чат')}</h1>
            <p id="intro">
              {session
                ? tr(
                    'Модель работает на Mac в этой сети. Память беседы ограничена 12 последними парами сообщений.',
                  )
                : notice ||
                  tr(
                    'Это временная беседа с локальной моделью на другом Mac. Сообщения передаются по Wi-Fi без шифрования. Не вводите личные данные.',
                  )}
            </p>
            {!session && (
              <button id="join" className="primary" disabled={working} onClick={connect}>
                {tr('Начать беседу')}
              </button>
            )}
          </div>
        )}
        <div id="messages">
          {session?.turns.map((pair, i) => (
            <Exchange key={i} pair={pair} />
          ))}
          {pending && <Exchange pending pair={pending.pair} live={pending.answer} />}
        </div>
      </section>
      {session && (
        <Composer
          autoTokens={session.ceiling}
          tokenCeiling={session.ceiling}
          replyLength={replyLength}
          setReplyLength={setReplyLength}
          value={draft}
          change={change}
          send={send}
          stop={() => controller.current?.abort()}
          disabled={expired || (working && !controller.current)}
          busy={!!controller.current}
          label={session.label}
          notice={expired ? tr('Время вышло. Попросите новую ссылку.') : notice}
        />
      )}
    </main>
  )
}
createRoot(document.getElementById('root')!).render(<Guest />)
