import type { Energy } from './energy'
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
  stage = (status: string) => {
    this.status = status
    for (const listener of this.listeners) listener()
  }
  snapshot = () => this.text || this.status
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  append = (chunk: string) => {
    this.text += chunk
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
