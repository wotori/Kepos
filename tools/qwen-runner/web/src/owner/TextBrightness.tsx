import { useLayoutEffect, useState } from 'react'
import type { Theme } from '../api/owner'

type DarkTheme = Exclude<Theme, 'light'>
const defaults = { oled: 78, green: 100, graphite: 100 }
const minimum = { oled: 60, green: 70, graphite: 70 }
const key = (theme: DarkTheme) => 'kepos.textBrightness.' + theme

// A laptop and a remote display can need different brightness levels. The
// standalone site keeps all changes in memory, including imported conversations.
function initial(remember: boolean) {
  const values = { ...defaults }
  if (remember) {
    try {
      for (const theme of Object.keys(defaults) as DarkTheme[]) {
        const level = Number(localStorage.getItem(key(theme)))
        if (Number.isInteger(level) && level >= minimum[theme] && level <= 100) values[theme] = level
      }
    } catch {
      // A browser with storage disabled can still adjust the current tab.
    }
  }
  return values
}

export function TextBrightness({ theme, remember }: { theme: Theme; remember: boolean }) {
  const [values, setValues] = useState(() => initial(remember))
  const [temporary, setTemporary] = useState(false)
  const level = theme === 'light' ? undefined : values[theme]
  useLayoutEffect(() => {
    if (level === undefined) return
    const style = document.documentElement.style
    style.setProperty('--text-level', level + '%')
    return () => {
      style.removeProperty('--text-level')
    }
  }, [level])
  if (theme === 'light') return null

  function change(value: number) {
    setValues((old) => ({ ...old, [theme]: value }))
    if (!remember || theme === 'light') return
    try {
      if (value === defaults[theme]) localStorage.removeItem(key(theme))
      else localStorage.setItem(key(theme), String(value))
      setTemporary(false)
    } catch {
      setTemporary(true)
    }
  }
  return (
    <div className="text-brightness">
      <label htmlFor="textLevel">Яркость текста</label>
      <output htmlFor="textLevel">{level}%</output>
      <button
        type="button"
        aria-label="Сбросить яркость текста"
        title={'Вернуть ' + defaults[theme] + '%'}
        onClick={() => change(defaults[theme])}
        disabled={level === defaults[theme]}
      >
        ↺
      </button>
      <input
        type="range"
        id="textLevel"
        min={minimum[theme]}
        max={100}
        value={level}
        aria-valuetext={level + '%'}
        onChange={(e) => change(e.currentTarget.valueAsNumber)}
      />
      {temporary && <p role="status">Яркость изменена только в этой вкладке.</p>}
    </div>
  )
}
