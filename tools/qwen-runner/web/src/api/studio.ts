import type { ModelCheck, Harness, CompanionCommand, CompanionResult } from './companion'

export type NodeDefinition = {
  kind: string
  on: string
  outcomes: string[]
  capability: string
  model: boolean
  params: string[]
}
export type GraphNode = {
  id: string
  kind: string
  next?: Record<string, string>
  limit?: number
  prompt?: string
  source?: 'current_user_turn'
  text?: string
}
export type Graph = {
  format: 'kepos.graph/1' | 'kepos.trace/1'
  on: string
  id: string
  entry: string
  revision: number
  budget: { steps: number; modelCalls: number; tokens?: number; seconds?: number }
  nodes: GraphNode[]
}
export type Run = {
  id: string
  kind: 'assistant' | 'file' | 'npc' | 'trial'
  revision: number
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'paused' | 'cancelled'
  at: number
  chat?: string
  branch?: string
  turn?: string
  parentRunId?: string
  fromSeq?: number
  model?: string
  reply?: string
  question?: string
}
export type TraceEvent = {
  seq: number
  nodeId: string
  visit: number
  type: 'started' | 'finished' | 'failed' | 'waiting'
  outcome?: string
  next?: string
  elapsedMs?: number
  tokens?: number
  memoryIds?: number[]
  memoryRevisions?: number[]
}
export type Cost = Pick<TraceEvent, 'tokens' | 'elapsedMs'>
export type Trace = { run: Run; events: TraceEvent[]; graph: Graph }
export type MemoryRecord = {
  id: number
  revision: number
  status: 'pending' | 'approved'
  key: string
  value: string
  project: string | null
  chat: string
  turn: string
  branch: string
  title: string
  source: string
  sourceProject: string | null
  archived: boolean
  replaces?: number | null
}
export type Overview = {
  catalog: NodeDefinition[]
  personal: Graph
  npc: Graph
  harnesses?: { id: number; harness: Harness; tested?: ModelCheck[] }[]
  versions: Graph[]
  runs: Run[]
  memory: MemoryRecord[]
  trial?: Cost & { runId: string; reply: string }
}
export type StudioRequest =
  | { action: 'companion'; command: CompanionCommand }
  | { action: 'overview' | 'pending' }
  | { action: 'saveHarness'; harness: Harness }
  | { action: 'removeHarness'; id: number }
  | { action: 'validate'; graph: Graph }
  | { action: 'publish'; graph: Graph; baseRevision: number }
  | { action: 'trace'; runId: string; after?: number }
  | { action: 'cancel' | 'resume'; runId: string }
  | { action: 'trial'; graph: Graph; question: string; model: string; parentRunId?: string; fromSeq?: number }
  | { action: 'approve' | 'reject' | 'forget'; id: number; revision: number }
  | { action: 'edit'; id: number; revision: number; key: string; value: string; project: string | null }
export type StudioResponse =
  | CompanionResult
  | Overview
  | Trace
  | { pending: number; turns?: { chat: string; turn: string; id: string }[] }
  | { issue: string; error?: { code: string; nodeId?: string } }
export type Source = { id: string; branch: string; turn: string; side: 'question' | 'answer' }
