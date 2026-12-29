import { tr } from '../i18n'
import { useEffect, useState } from 'react'
import './analysis-progress.css'

type Props = {
  name: string
  label: string
  total: number
  completed?: number
  description?: string
}

export function AnalysisProgress({ name, label, total, completed, description }: Props) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const start = performance.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return (
    <div className="analysis-progress">
      <div className="analysis-caption">
        <span role="status">{label}</span>
        <span className="analysis-time" title={tr('Прошло с начала запуска')}>
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </span>
      </div>
      <div
        className="analysis-track"
        role="progressbar"
        aria-label={name}
        aria-valuetext={description ?? label}
        aria-valuenow={completed}
        aria-valuemax={completed === undefined ? undefined : total}
      >
        <div style={{ width: completed === undefined ? undefined : (completed / total) * 100 + '%' }} />
      </div>
    </div>
  )
}
