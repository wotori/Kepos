import type { LifeRequest, LifeSnapshot } from './life'
import type { Graph } from './studio'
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
// The source of a decision at the time of the turn, independent of the current binding.
export type Source =
  | { kind: 'model'; model: string; digest?: string; requested?: boolean }
  | { kind: 'rules' | 'simulation' | 'owner' | 'unknown' }
export type Entry = {
  source?: Source
  step: number
  kind: 'talk' | 'tick' | 'tune'
  message: string
  reply: string
  action: Interaction['action'] | 'tune'
  before: Traits
  after: Traits
}
export type Visit = { nodeId: string; kind: string; outcome: string; ms: number }
export type MindState = {
  temperament: string
  values: string
  mood: number
  focus: string
  reflection: string
  compacted: number
  summary: string
  episodes: {
    source?: Source
    step: number
    channel: 'field' | 'simulation' | 'talk'
    lesson: string
    mood: number
    focus: string
  }[]
  bonds: { peer: string; name: string; trust: number; tension: number; encounters: number; source?: Source }[]
}
export type Backup = {
  format: 'kepos.private/1'
  character: Character
  mind: MindState
  memories: string[]
  memorySources?: Source[]
}
export type Harness = {
  graph?: Graph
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
  outlook?: Pick<MindState, 'temperament' | 'values'>
  config: Config
  traits?: Traits
  harness?: Harness
}
export type Companion = Appearance & {
  mind: MindState
  harness?: Harness
  id: string
  revision: number
  config: Config
  traits: Traits
  trust: number
  stress: number
  history: Entry[]
  memories: { id: number; step: number; text: string; approved: boolean; source?: Source }[]
}
type Target = Pick<Companion, 'id' | 'revision'>
export type CompanionCommand =
  | { op: 'list' }
  | { op: 'archived' }
  | (Target & { op: 'archive'; name: string; restore: boolean; confirm: true })
  | { op: 'life'; request: LifeRequest }
  | { op: 'progress'; id: string }
  | { op: 'previewBackup'; snapshot: unknown }
  | { op: 'restore'; snapshot: Backup; name: string }
  | (Target & { op: 'backup' })
  | (Target & { op: 'outlook'; temperament: string; values: string })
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
  archived?: (Target & { name: string })[]
  archiveUnavailable?: number
  life?: LifeSnapshot
  trace?: Visit[]
  modelUsed?: boolean
  progress?: {
    visits: Visit[]
    current: string
    revision: number
    topology: Graph['nodes']
    entry: string
  } | null
  backup?: Backup
  tested?: ModelCheck[]
  character?: Character
  companions: (Pick<Actor, 'avatar' | 'about' | 'id'> & { name: string })[]
  companion: Companion | null
  unavailable: number
  graph?: object
  scene?: Scene
}
