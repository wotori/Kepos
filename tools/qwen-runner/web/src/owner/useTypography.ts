import { useLayoutEffect, useState } from 'react'
import { themes, type Theme } from '../api/owner'

type TextStyle = { color: string; weight: number; brightness: number; saturation?: number }
export const defaults: Record<Theme, TextStyle> = {
  oled: { color: '#f4f4f4', weight: 400, brightness: 78 },
  green: { color: '#e1efef', weight: 400, brightness: 100 },
  graphite: { color: '#f0f0f3', weight: 400, brightness: 100 },
  light: { color: '#1b1d22', weight: 400, brightness: 100 },
  matrix: { color: '#83ed9d', weight: 400, brightness: 100 },
}
export const minimum = { oled: 60, green: 70, graphite: 70, matrix: 60, light: 100 }
const brightnessKey = (theme: Theme) => 'kepos.textBrightness.' + theme
const styleKey = (theme: Theme) => 'kepos.typography.' + theme
const valid = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max

function load(remember: boolean) {
  const styles = { ...defaults }
  if (!remember) return styles
  for (const theme of Object.keys(themes) as Theme[]) {
    try {
      const brightness = Number(localStorage.getItem(brightnessKey(theme)))
      const style = { ...defaults[theme] }
      styles[theme] = style
      if (valid(brightness, minimum[theme], 100)) style.brightness = brightness
      const saved = JSON.parse(localStorage.getItem(styleKey(theme)) ?? '{}')
      if (typeof saved?.color === 'string' && /^#[0-9a-f]{6}$/i.test(saved.color)) style.color = saved.color
      if (valid(saved?.weight, 300, 700)) style.weight = saved.weight
      if (valid(saved?.saturation, 0, 100)) style.saturation = saved.saturation
    } catch {
      // Storage may be blocked or one of the entries damaged.
    }
  }
  return styles
}

// Keep the picker's original color so moving saturation to zero and back
// preserves the hue. A neutral starting swatch takes a green tint.
export function textColor({ color, saturation }: Pick<TextStyle, 'color' | 'saturation'>) {
  const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16))
  const low = Math.min(...rgb),
    high = Math.max(...rgb)
  const mid = (low + high) / 2
  const range = Math.min(mid, 255 - mid)
  const base = range ? Math.round((50 * (high - low)) / range) : 0
  if (saturation === undefined || saturation === base) return { hex: color, saturation: base }
  const hue = high === low ? [-1, 1, 0] : rgb.map((c) => ((c - mid) * 2) / (high - low))
  const hex =
    '#' +
    hue
      .map((c) =>
        Math.round(mid + (c * range * saturation) / 100)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  return { hex, saturation }
}

export function useTypography(theme: Theme, choose: (theme: Theme) => void, remember: boolean) {
  const [styles, setStyles] = useState(() => load(remember))
  const [temporary, setTemporary] = useState(!remember)
  const style = styles[theme]
  const { hex, saturation } = textColor(style)
  useLayoutEffect(() => {
    const root = document.documentElement.style
    root.setProperty('--text-level', style.brightness + '%')
    root.setProperty('--reader-base', hex)
    root.setProperty('--reader-weight', String(style.weight))
    return () => {
      root.removeProperty('--text-level')
      root.removeProperty('--reader-base')
      root.removeProperty('--reader-weight')
    }
  }, [hex, style.brightness, style.weight])

  function change(patch: Partial<TextStyle>) {
    const next = { ...style, ...patch }
    setStyles((old) => ({ ...old, [theme]: next }))
    if (!remember) return
    try {
      const { brightness, ...type } = next
      if (brightness === defaults[theme].brightness) localStorage.removeItem(brightnessKey(theme))
      else localStorage.setItem(brightnessKey(theme), String(brightness))
      if (
        type.color === defaults[theme].color &&
        type.weight === defaults[theme].weight &&
        type.saturation === undefined
      )
        localStorage.removeItem(styleKey(theme))
      else localStorage.setItem(styleKey(theme), JSON.stringify(type))
      setTemporary(false)
    } catch {
      setTemporary(true)
    }
  }
  return { theme, choose, style, hex, saturation, change, temporary }
}
