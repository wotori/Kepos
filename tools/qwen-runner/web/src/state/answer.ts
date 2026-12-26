// Only the current answer subscribes. A fast local model can send many tokens
// between frames. Keep the entire text for stop/retry, publish once per frame.
export class Answer {
  private text = ''
  private listeners = new Set<() => void>()
  private frame?: number
  snapshot = () => this.text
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
