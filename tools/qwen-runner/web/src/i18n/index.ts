import { useSyncExternalStore } from 'react'
import chinese from './zh-CN.json' with { type: 'json' }

export type Language = 'ru' | 'zh-CN'
type Message = keyof typeof chinese
const key = 'kepos.language'
const listeners = new Set<() => void>()

export function detectLanguage(saved: string | null, browser: string): Language {
  if (saved === 'ru' || saved === 'zh-CN') return saved
  return /^zh(?:-|$)/i.test(browser) ? 'zh-CN' : 'ru'
}

function initialLanguage(): Language {
  if (typeof document === 'undefined') return 'ru'
  let saved: string | null = null
  try {
    saved = localStorage.getItem(key)
  } catch {
    // Storage is optional in private windows and embedded browsers.
  }
  const host = document.documentElement
  if (!saved && host?.dataset.ekza === 'true') saved = host.lang
  return detectLanguage(saved, typeof navigator === 'undefined' ? '' : navigator.language)
}

let current = initialLanguage()
export const language = () => current
export const locale = () => (current === 'ru' ? 'ru-RU' : 'zh-CN')

// Only call these functions for application-owned copy. Never translate
// conversation text, model output, filenames, custom labels or protocol keys.
export function tr(source: Message): string {
  return current === 'zh-CN' ? chinese[source] : source
}

// Known labels and errors supplied by an independently versioned host.
export function uiText(source: string): string {
  return current === 'zh-CN' && Object.hasOwn(chinese, source) ? chinese[source as Message] : source
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useLanguage() {
  return useSyncExternalStore(subscribe, language, language)
}

const initialTitle = typeof document === 'undefined' ? '' : document.title
function applyLanguage() {
  if (typeof document === 'undefined') return
  document.documentElement.lang = current
  if (initialTitle && Object.hasOwn(chinese, initialTitle)) document.title = uiText(initialTitle)
}
applyLanguage()

export function setLanguage(next: Language) {
  if (next !== 'ru' && next !== 'zh-CN') return
  try {
    if (typeof window !== 'undefined') localStorage.setItem(key, next)
  } catch {
    // The selection still applies to this page without a reload.
  }
  if (current === next) return
  current = next
  applyLanguage()
  for (const listener of listeners) listener()
}

// Cache Intl instances by language without capturing the initial selection.
export function dateFormatter(options: Intl.DateTimeFormatOptions) {
  const formatters = new Map<Language, Intl.DateTimeFormat>()
  return (value: number | Date) => {
    let formatter = formatters.get(current)
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale(), options)
      formatters.set(current, formatter)
    }
    return formatter.format(value)
  }
}
