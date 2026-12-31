// Server side only. Never accept op, binary, credentials, or snapshots from a player.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export async function createRoom({ binary = 'kepos-npc', scene, snapshot, infer }) {
  if (typeof infer !== 'function' || (scene == null) === (snapshot == null)) {
    throw new TypeError('Supply infer and either a scene or a trusted snapshot')
  }
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const pending = []
  let closed = false
  function close(error = new Error('NPC bridge closed')) {
    if (closed) return
    closed = true
    for (const { reject } of pending.splice(0)) reject(error)
    child.stdin.end()
  }
  child.on('error', close)
  child.stdin.on('error', close)
  lines.on('close', () => close())
  lines.on('line', (line) => {
    const current = pending.shift()
    if (!current) return close()
    try {
      const result = JSON.parse(line)
      if (result.error) current.reject(new Error('NPC: ' + result.error))
      else current.resolve(result)
    } catch (error) {
      current.reject(error)
      close(error)
    }
  })
  function call(message) {
    return new Promise((resolve, reject) => {
      if (closed) throw new Error('NPC bridge closed')
      const line = JSON.stringify(message) + '\n'
      if (Buffer.byteLength(line) >= 1 << 20 || pending.length >= 32) throw new Error('NPC bridge limit')
      pending.push({ resolve, reject })
      child.stdin.write(line)
    })
  }
  try {
    await call(snapshot == null ? { op: 'open', scene } : { op: 'restore', snapshot })
  } catch (error) {
    close()
    throw error
  }
  return {
    async turn(actor, stimulus = '') {
      const { ticket, prompt } = await call({ op: 'prepare', actor, stimulus })
      const raw = await infer(prompt)
      return call({ op: 'commit', ticket, raw })
    },
    observe(actor, target, action, reply) {
      return call({ op: 'observe', actor, target, action, reply })
    },
    async save() {
      return (await call({ op: 'save' })).snapshot
    },
    dispose() {
      close()
    },
  }
}

export function ollama(model) {
  return async ({ system, user, schema }) => {
    const response = await fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify({
        model,
        stream: false,
        format: schema,
        options: { num_predict: 384 },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    })
    if (!response.ok) throw new Error('Ollama HTTP ' + response.status)
    const result = await response.json()
    if (result.done_reason !== 'stop') throw new Error('Incomplete NPC response')
    return result.message.content
  }
}
