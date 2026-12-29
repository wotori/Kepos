import type { Energy } from './energy'
import { stageLabel } from '../i18n/stage'
import { maxThinkingChars } from '../../../client/strategy-settings.mjs'

export type ContextUsage = {
  capacity: number
  input: number
  output: number
  limit: number
  omitted: number
  /** Subset of omitted pairs whose question alone was retained. */
  recalled?: number
  estimated: boolean
}

export type TaskUsage = {
  calls: number
  maxCalls: number
  parts: number
  repairs: number
  elapsedMs: number
  input: number
  output: number
  maxOutput: number
  estimated: boolean
}

export type Trace = {
  budget?: TaskUsage
  context?: ContextUsage
  thinking: string
  plan?: string
  truncated: boolean
  steps: { label: string; characters?: number; context?: ContextUsage }[]
  answering: boolean
}

const emptyTrace: Trace = { thinking: '', steps: [], answering: false, truncated: false }

// Only the current answer subscribes. A fast local model can send many tokens
// between frames. Keep the entire text for stop/retry, publish once per frame.
export class Answer {
  private text = ''
  private point?: Energy
  energy = () => this.point
  meter = (point: Energy) => {
    this.point = point
    for (const listener of this.listeners) listener()
  }
  private listeners = new Set<() => void>()
  private frame?: number
  private status = ''
  private detail?: Trace
  trace = () => this.detail
  stage = (status: string) => {
    this.status = status
    // A router can hand the question back to chat without using any tool.
    const detail = this.detail ?? emptyTrace
    this.detail = status ? { ...detail, steps: [...detail.steps, { label: status }] } : undefined
    for (const listener of this.listeners) listener()
  }
  plan = (plan: string) => {
    if (!this.detail?.steps.length || !plan) return
    this.detail = { ...this.detail, plan: plan.slice(0, 160) }
    this.publish()
  }
  budget = (budget: TaskUsage) => {
    this.detail = { ...(this.detail ?? emptyTrace), budget }
    this.publish()
  }
  context = (context: ContextUsage) => {
    const detail = this.detail ?? emptyTrace
    const last = detail.steps.at(-1)
    this.detail = {
      ...detail,
      context,
      steps: last ? [...detail.steps.slice(0, -1), { ...last, context }] : detail.steps,
    }
    this.publish()
  }
  characters = (characters: number) => {
    const last = this.detail?.steps.at(-1)
    if (!last || !this.detail) return
    this.detail = { ...this.detail, steps: [...this.detail.steps.slice(0, -1), { ...last, characters }] }
    this.publish()
  }
  think = (chunk: string, truncated: boolean) => {
    const detail = this.detail ?? emptyTrace
    if (detail.truncated || (!chunk && !truncated)) return
    const room = maxThinkingChars - detail.thinking.length
    this.detail = {
      ...detail,
      thinking: detail.thinking + chunk.slice(0, room),
      truncated: truncated || chunk.length > room,
    }
    this.publish()
  }
  snapshot = () => this.text || stageLabel(this.status)
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  append = (chunk: string) => {
    this.text += chunk
    if (this.detail && !this.detail.answering && chunk.trim())
      this.detail = { ...this.detail, answering: true }
    this.publish()
  }
  private publish() {
    this.frame ??= requestAnimationFrame(() => {
      this.frame = undefined
      for (const listener of this.listeners) listener()
    })
  }
  finish() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    return this.text
  }
}
