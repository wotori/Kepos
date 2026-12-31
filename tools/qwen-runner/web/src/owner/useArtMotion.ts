import { useEffect, useState } from 'react'

const key = 'kepos.art.motion'

function preference() {
  try {
    const value = localStorage.getItem(key)
    if (value === 'on' || value === 'off') return value === 'on'
  } catch {
    // Storage can be disabled. Keep the override in this view.
  }
  return undefined
}

export function useArtMotion() {
  const [media] = useState(() => matchMedia('(prefers-reduced-motion: reduce)'))
  const [reduced, setReduced] = useState(media.matches)
  const [override, setOverride] = useState(preference)
  useEffect(() => {
    const update = () => setReduced(media.matches)
    media.addEventListener('change', update)
    update()
    return () => media.removeEventListener('change', update)
  }, [media])
  const system = !reduced
  const enabled = override ?? system
  function toggle() {
    // Return to following the system when the requested setting matches it.
    const next = !enabled === system ? undefined : !enabled
    setOverride(next)
    try {
      if (next === undefined) localStorage.removeItem(key)
      else localStorage.setItem(key, next ? 'on' : 'off')
    } catch {
      // The in-memory choice still works.
    }
  }
  return { enabled, reduced, toggle }
}
