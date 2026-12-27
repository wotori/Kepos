import { useEffect, useEffectEvent } from 'react'

// Ctrl+Shift+T reopens closed tabs outside macOS. Leave Command and ordinary
// text input alone, and use physical keys for both Latin and Cyrillic layouts.
const mac = /Mac|iPhone|iPad/.test(navigator.platform)
type Key = 'F' | 'G' | 'T' | 'Escape'
export const shortcut = (key: Exclude<Key, 'Escape'>) => (mac ? 'Control' : 'Alt') + '+Shift+' + key

export function useShortcut(key: Key, action: (() => void) | undefined, dialog?: string) {
  const handle = useEffectEvent((event: KeyboardEvent) => {
    if (!action || event.defaultPrevented || event.isComposing || event.repeat || event.metaKey) return
    if (key === 'Escape') {
      if (event.key !== 'Escape' || event.ctrlKey || event.altKey || event.shiftKey) return
    } else if (!event.shiftKey || event.ctrlKey !== mac || event.altKey === mac || event.code !== 'Key' + key)
      return
    const open = document.querySelectorAll('dialog[open]')
    if (dialog ? open.length !== 1 || open[0].id !== dialog : open.length) return
    event.preventDefault()
    action()
  })
  useEffect(() => {
    const listen = (event: KeyboardEvent) => handle(event)
    window.addEventListener('keydown', listen)
    return () => window.removeEventListener('keydown', listen)
  }, [])
}
