import type { Config, Traits, Visit } from './companion'
import type { Interaction } from './owner'

export const avatars = ['astronaut', 'jennifer', 'david', 'kate', 'orbit', 'kitten'] as const
export type Actor = {
  id: string
  avatar: (typeof avatars)[number]
  x: number
  z: number
  yaw: number
  about: string
}
export type World = { format: 'kepos.world/1'; title: string; radius: number; actors: Actor[] }
export type Line = { actor: string; text: string }
export type Gesture = 'wave' | 'nod' | 'idle' | 'happy' | 'surprised'
type Nearby = Actor & {
  name: string
  distance: number
  role?: string
  goal?: string
  drive?: Config['drive']
  traits?: Traits
}
export type Scene = {
  trace?: Visit[]
  modelUsed?: boolean
  waitSeconds?: number
  world: World
  perception: { self: Actor & { name: string }; nearby: Nearby[] }
  event: null | { action: Interaction['action']; target: string | null; gesture: Gesture; reply: string }
}
export type FieldRequest = {
  world: World
  selected: string
  debug: boolean
  step?: { revision: number; recent: Line[]; model?: string; external?: { token: string } }
}
