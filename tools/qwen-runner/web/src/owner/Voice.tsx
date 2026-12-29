import { tr } from '../i18n'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { VoiceRequest } from '../api/owner'
import { RequestError } from '../api/transport'
import processor from './voice-worklet.js?worker&url'
import './voice.css'

export function useVoiceSupport(request?: VoiceRequest) {
  const [available, set] = useState(false)
  useEffect(() => {
    if (!request) return
    const control = new AbortController()
    void request('/voice/status', {}, control.signal)
      .then(async (response) => {
        if (response.ok && (await response.json()).available === true && !control.signal.aborted) set(true)
      })
      .catch(() => {}) // Older workers have no voice endpoint.
    return () => control.abort()
  }, [request])
  return available ? request : undefined
}

function encode(clip: Int16Array) {
  const bytes = new Uint8Array(clip.buffer)
  let raw = ''
  for (let i = 0; i < bytes.length; i += 16384) raw += String.fromCharCode(...bytes.subarray(i, i + 16384))
  return btoa(raw)
}

type Action = 'send' | 'review'
type Recording = {
  control: AbortController
  context: AudioContext
  stream?: MediaStream
  node?: AudioWorkletNode
  timer?: number
  action?: Action
}
function release(current: Recording) {
  clearTimeout(current.timer)
  current.stream?.getTracks().forEach((track) => track.stop())
  current.node?.port.close()
  current.node?.disconnect()
  if (current.context.state !== 'closed') void current.context.close().catch(() => {})
}

export function Voice({
  request,
  result,
  reviewOnly,
}: {
  request: VoiceRequest
  result: (text: string, send: boolean) => void
  reviewOnly?: boolean
}) {
  const current = useRef<Recording | null>(null)
  const [phase, set] = useState<'idle' | 'asking' | 'recording' | 'recognizing'>('idle')
  const [seconds, time] = useState(0)
  const [level, meter] = useState(0)
  const [error, warn] = useState('')
  function cancel(message = '') {
    const active = current.current
    if (active) {
      current.current = null
      active.control.abort()
      release(active)
    }
    set('idle')
    warn(message)
  }
  useLayoutEffect(() => {
    const interrupt = () => {
      if (current.current) cancel(tr('Запись отменена. Ничего не отправлено.'))
    }
    const visibility = () => {
      if (document.hidden) interrupt()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && current.current) {
        e.stopPropagation()
        e.preventDefault()
        cancel()
      }
    }
    window.addEventListener('pagehide', interrupt)
    window.addEventListener('keydown', key, true)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('pagehide', interrupt)
      window.removeEventListener('keydown', key, true)
      document.removeEventListener('visibilitychange', visibility)
      const active = current.current
      current.current = null
      if (active) {
        active.control.abort()
        release(active)
      }
    }
  }, [])
  async function recognize(active: Recording, clip: Int16Array) {
    if (current.current !== active) return
    release(active)
    if (clip.length < 8000) return cancel(tr('Слишком короткая запись. Повторите ещё раз.'))
    set('recognizing')
    active.timer = window.setTimeout(() => cancel(tr('Whisper не ответил вовремя.')), 190000)
    try {
      const response = await request('/voice', { pcm: encode(clip) }, active.control.signal)
      if (current.current !== active) return
      const text = (await response.json()).text
      if (current.current !== active) return
      if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw Error()
      clearTimeout(active.timer)
      current.current = null
      set('idle')
      // The time limit always returns a draft. Only an explicit send submits it.
      result(text.trim(), active.action === 'send')
    } catch (error) {
      if (current.current !== active) return
      if (error instanceof RequestError && error.status === 422)
        return cancel(tr('Не удалось разобрать речь. Попробуйте ещё раз.'))
      if (error instanceof RequestError && error.status === 429)
        return cancel(tr('Whisper занят. Попробуйте чуть позже.'))
      cancel(tr('Ошибка распознавания. Проверьте подключение к компьютеру.'))
    }
  }
  async function start() {
    if (current.current) return
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode)
      return warn(tr('Запись недоступна в этом браузере.'))
    warn('')
    time(0)
    meter(0)
    set('asking')
    let active: Recording | undefined
    try {
      const context = new AudioContext()
      const rec: Recording = { control: new AbortController(), context }
      active = current.current = rec
      const ready = context.resume().then(
        () => true,
        () => false,
      )
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, noiseSuppression: true, echoCancellation: true },
      })
      if (current.current !== rec) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      rec.stream = stream
      stream.getAudioTracks()[0].onended = () => {
        if (current.current === rec) cancel(tr('Микрофон отключён.'))
      }
      rec.timer = window.setTimeout(() => {
        if (current.current === rec) cancel(tr('Не удалось запустить запись.'))
      }, 12000)
      if (!(await ready)) throw Error()
      if (current.current !== rec) return
      await context.audioWorklet.addModule(processor)
      if (current.current !== rec) return
      const node = (rec.node = new AudioWorkletNode(context, 'kepos-voice', {
        channelCount: 1,
        channelCountMode: 'explicit',
      }))
      node.onprocessorerror = () => {
        if (current.current === rec) cancel(tr('Не удалось записать звук.'))
      }
      node.port.onmessage = ({ data }) => {
        if (current.current !== rec) return
        if (data.clip) return void recognize(rec, data.clip)
        time(data.seconds)
        meter(Math.min(1, Math.sqrt(data.peak) * 2))
      }
      context.createMediaStreamSource(stream).connect(node)
      node.connect(context.destination) // Worklet outputs silence.
      clearTimeout(rec.timer)
      set('recording')
      rec.timer = window.setTimeout(() => {
        if (current.current === rec) cancel(tr('Запись прервана.'))
      }, 95000)
    } catch (e) {
      if (!active || current.current === active)
        cancel(
          e instanceof DOMException && e.name === 'NotAllowedError'
            ? tr('Разрешите доступ к микрофону в браузере.')
            : tr('Не удалось включить микрофон.'),
        )
    }
  }
  function finish(action: Action) {
    const rec = current.current
    if (!rec?.node || rec.action) return
    rec.action = action
    rec.node.port.postMessage('finish')
  }
  if (phase === 'idle')
    return (
      <>
        {error && (
          <div className="voice-error" role="alert">
            {error}
          </div>
        )}
        <button
          className="voice-mic"
          type="button"
          onClick={() => void start()}
          aria-label={tr('Записать голосовое сообщение')}
          title={tr('Записать голосовое сообщение')}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <rect x="9" y="2" width="6" height="13" rx="3" />
            <path d="M5 11a7 7 0 0 0 14 0M12 18v4M9 22h6" />
          </svg>
        </button>
      </>
    )
  return (
    <div className="voice-active">
      {phase === 'recording' ? (
        <>
          <div className="voice-time">
            <i style={{ transform: 'scale(' + (1 + level) + ')' }} />
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')} / 1:30
          </div>
          <button type="button" onClick={() => finish('review')}>
            {tr('В черновик')}
          </button>
          {!reviewOnly && (
            <button type="button" className="primary" onClick={() => finish('send')}>
              {tr('Отправить')}
            </button>
          )}
        </>
      ) : (
        <span role="status">
          {phase === 'asking' ? tr('Подключаю микрофон…') : tr('Whisper распознаёт речь…')}
        </span>
      )}
      <button
        type="button"
        className="voice-cancel"
        aria-label={tr('Отменить голосовое сообщение')}
        onClick={() => cancel()}
      >
        ×
      </button>
    </div>
  )
}
