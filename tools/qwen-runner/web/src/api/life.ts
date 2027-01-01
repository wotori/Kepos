import type { Visit } from './companion'
import type { Gesture, World } from './field'
import type { Interaction } from './owner'

type Caps = {
  turns: number
  calls: number
  minutes: number
  interval: number
}
export type LifeSession = Caps & {
  id: string
  title: string
  status: 'running' | 'paused' | 'stopped' | 'done' | 'failed'
  reason?: string | null
  startedAt: number
  expiresAt: number
  nextAt?: number | null
  acting?: string | null
  rotation: number
  completed: number
  usedCalls: number
  seq: number
  models: Record<string, string>
  names: Record<string, string>
  parent?: { id: string; seq: number } | null
}
export type LifeEvent = {
  seq: number
  at: number
  world: World
  actor: string
  text: string
  audience: string[]
  action?: Interaction['action'] | null
  target?: string | null
  model?: string | null
  modelUsed?: boolean
  modelRequested?: boolean
  mood?: number
  trust?: number
  gesture?: Gesture | null
  harness?: string | null
  trace?: Visit[]
}
export type LifeSnapshot = {
  sessions: LifeSession[]
  current: LifeSession | null
  events: LifeEvent[]
}
export type Paid = { paid?: true; external?: Record<string, { token: string }> }
export type LifeRequest =
  | (Caps &
      Paid & {
        action: 'start'
        world: World
        models: Record<string, string>
        opening?: string
        confirm: true
      })
  | { action: 'status'; id?: string; after?: number }
  | { action: 'list' }
  | { action: 'pause' | 'stop' | 'remove'; id: string }
  | (Paid & { action: 'resume'; id: string })
  | { action: 'say'; id: string; text: string }
  | (Caps & { action: 'fork'; id: string; seq: number; models: Record<string, string> })
