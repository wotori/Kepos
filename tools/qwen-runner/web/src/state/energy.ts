import profiles from '../../../../kepos-core/src/library/power.json'
export { profiles }
export type PowerMode = keyof typeof profiles
export type GenerationBudget = {
  threadsOnly?: boolean
  contextTokens?: number
  maxCalls?: number
  maxSeconds?: number
  maxTokens?: number
}
export type Energy = {
  generation?: {
    budget?: GenerationBudget
    stop: string
    capacity: number
    calls: Array<{
      capacity?: number
      rejected?: boolean
      input: number
      output: number | null
      estimated: boolean
      limit: number
      omitted: number
      sources?: number
    }>
  }
  mode: PowerMode
  seconds: number
  samples: number
  source?: 'battery' | 'system' | 'package'
  wh?: number
  cpuPct?: number
  watts?: number
  tokens?: number
  batteryPct?: number
  tempC?: number
  threads?: number
}

export function powerMode(value?: string): PowerMode {
  return value && Object.hasOwn(profiles, value) ? (value as PowerMode) : 'standard'
}

export function ceiling(mode: PowerMode, air: boolean) {
  const cap = profiles[mode].tokens
  if (!air) return cap ?? undefined
  const server = Number(document.documentElement.dataset.cap) || 0
  return Math.min(server || 512, cap ?? (mode === 'standard' ? server || 32 : 512))
}
