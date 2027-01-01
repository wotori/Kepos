import { createContext, useContext, useState, type ReactNode } from 'react'
import type { Speech } from './useField'
import type { Backup, Character, CompanionCommand, Harness } from '../../api/companion'
import type { Overview, StudioRequest, Graph } from '../../api/studio'
import { tr } from '../../i18n'
import './lab.css'

export type Send = (
  command: CompanionCommand,
  receive?: (character: Character, backup?: Backup) => void,
) => Promise<boolean>
export type Connection = { model: string; external?: { token: string } }
export type Library = {
  data: Overview
  draft?: Graph
  harnesses: NonNullable<Overview['harnesses']>
  refresh: (request: StudioRequest) => Promise<Overview | undefined>
  busy: boolean
}

const colorKey = 'kepos.field.appearance'
function useSession() {
  const [dark, setDark] = useState(() => {
    try {
      const setting = localStorage.getItem(colorKey)
      if (setting === 'dark' || setting === 'light') return setting === 'dark'
    } catch {
      /* The Studio also works without storage. */
    }
    return document.documentElement.dataset.theme !== 'light'
  })
  function toggle() {
    setDark(!dark)
    try {
      localStorage.setItem(colorKey, dark ? 'light' : 'dark')
    } catch {
      /* session only */
    }
  }
  const [files, update] = useState(new Map<string, File>())
  const [bindings, set] = useState(new Map<string, Connection>())
  const [lines, log] = useState<Speech[]>([])
  const [last, visit] = useState('')
  function attach(id: string, file?: File) {
    update((old) => {
      const next = new Map(old)
      if (file) next.set(id, file)
      else next.delete(id)
      return next
    })
  }
  function bind(id: string, connection?: Connection) {
    set((old) => {
      const next = new Map(old)
      if (connection) next.set(id, connection)
      else next.delete(id)
      return next
    })
  }
  return { dark, toggle, files, attach, bindings, bind, last, visit, lines, log }
}
const Context = createContext<ReturnType<typeof useSession> | null>(null)
export function Lab({ children }: { children: ReactNode }) {
  const session = useSession()
  return <Context.Provider value={session}>{children}</Context.Provider>
}
export const useLab = () => useContext(Context)!

export const modes = {
  observe: 'Наблюдать',
  ask: 'Расспрашивать',
  act: 'Предлагать',
  adapt: 'Подстраиваться',
} as const satisfies Record<Harness['initiative'], string>
export const looks = {
  astronaut: 'Космонавт',
  jennifer: 'Дженнифер',
  david: 'Дэвид',
  kate: 'Кейт',
  orbit: 'Орбит',
  kitten: 'Котёнок',
} as const
export const styles = {
  concise: 'Лаконичный',
  reflective: 'Вдумчивый',
  expressive: 'Эмоциональный',
  storyteller: 'Рассказчик',
} as const
export function Portrait({ avatar }: { avatar: keyof typeof looks }) {
  const [broken, hide] = useState(false)
  return document.documentElement.dataset.field === 'true' && !broken ? (
    <img loading="lazy" alt="" src={'/field/thumbs/' + avatar + '.webp'} onError={() => hide(true)} />
  ) : (
    <b aria-hidden="true">{tr(looks[avatar])[0]}</b>
  )
}

export function Lighting() {
  const { dark, toggle } = useLab()
  return (
    <button
      className="lab-light"
      aria-pressed={dark}
      aria-label={tr('Ночной режим сцены')}
      title={tr('Ночной режим сцены')}
      onClick={toggle}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {dark ? (
          <path d="M20.9 14A9 9 0 0 1 10 3.1a7 7 0 1 0 10.9 10.9Z" />
        ) : (
          <>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1" />
          </>
        )}
      </svg>
      {dark ? tr('Ночь') : tr('Свет')}
    </button>
  )
}
