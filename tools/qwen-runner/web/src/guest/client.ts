import { tr } from '../i18n'
import type { ReplyLength } from '../../../client/prompt.mjs'
import { transport } from '../api/transport'

export type Pair = { question: string; answer: string }
export type Session = { ceiling: number; label: string; expires: number; turns: Pair[] }

const post = transport(
  'X-Guest',
  {
    403: 'Ссылка недействительна или уже использована. Попросите новую.',
    409: 'Модель занята. Попробуйте ещё раз через минуту.',
    503: 'Модель сейчас недоступна. Сообщите владельцу Mac.',
  },
  'Связь прервалась. Проверьте Wi-Fi или попросите новую ссылку.',
)

// Only a deliberate tap consumes an invitation, never a link preview.
export function guestClient() {
  let invitation = location.hash.slice(1)
  let token = invitation ? '' : sessionStorage.getItem('guest') || ''
  history.replaceState(null, '', '/')
  return {
    invited: !!invitation,
    async connect(): Promise<Session> {
      if (!invitation && !token) throw Error(tr('Откройте полную ссылку из приглашения.'))
      const state = await (await post(token ? '/state' : '/join', token || invitation)).json()
      if (state.session) {
        token = state.session
        sessionStorage.setItem('guest', token)
        invitation = ''
      }
      return { ceiling: state.ceiling, label: state.label, expires: state.expires, turns: state.turns ?? [] }
    },
    send: (question: string, replyLength: ReplyLength, signal: AbortSignal) =>
      post('/send', token, { question, replyLength }, signal),
    clear: () => post('/clear', token),
    expire() {
      token = ''
      sessionStorage.removeItem('guest')
    },
  }
}
