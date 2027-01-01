import type { Actor, FieldRequest, Scene } from './field'
import type { Behavior, Interaction } from './owner'

export type Traits = Omit<Behavior, 'drive'>
export type Config = {
  name: string
  role: string
  goal: string
  drive: Behavior['drive']
  base: Traits
  plasticity: number
}
export type Entry = {
  step: number
  kind: 'talk' | 'tick' | 'tune'
  message: string
  reply: string
  action: Interaction['action'] | 'tune'
  before: Traits
  after: Traits
}
export type Harness = {
  name: string
  instruction: string
  context: number
  initiative: 'observe' | 'ask' | 'act' | 'adapt'
}
export type Appearance = Pick<Actor, 'avatar' | 'about'> & {
  style: 'concise' | 'reflective' | 'expressive' | 'storyteller'
}
export type Character = Appearance & {
  format: 'kepos.character/1'
  config: Config
  traits?: Traits
  harness?: Harness
}
export type Companion = Appearance & {
  harness?: Harness
  id: string
  revision: number
  config: Config
  traits: Traits
  trust: number
  stress: number
  history: Entry[]
  memories: { id: number; step: number; text: string; approved: boolean }[]
}
type Target = Pick<Companion, 'id' | 'revision'>
export type CompanionCommand =
  | { op: 'list' }
  | { op: 'preview'; character: unknown }
  | { op: 'instantiate'; character: Character; name: string; experience: boolean }
  | (Target & Appearance & { op: 'appearance' })
  | (Target & { op: 'harness'; harness: Harness | null })
  | (Target & { op: 'template'; experience: boolean })
  | { op: 'field'; request: FieldRequest }
  | { op: 'open'; id: string }
  | { op: 'create'; name: string }
  | (Target &
      (
        | { op: 'talk'; message: string; model: string; external?: { token: string } }
        | { op: 'tick' }
        | { op: 'tune'; config: Config }
        | { op: 'approve' | 'forget'; memoryId: number }
        | { op: 'graph'; includeMemories: boolean }
      ))
export type ModelCheck = { model: string; turns: number; lastAt: number; kind: 'talk' | 'field' }
export type CompanionResult = {
  tested?: ModelCheck[]
  character?: Character
  companions: (Pick<Actor, 'avatar' | 'about' | 'id'> & { name: string })[]
  companion: Companion | null
  unavailable: number
  graph?: object
  scene?: Scene
}
