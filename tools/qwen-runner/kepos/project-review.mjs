// Private adapter for the local foreground owner only. Only a fresh user
// instruction may introduce a root. Never infer one from history or a reply.
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CoreTransportError } from './core-wire.mjs'

const scanner = fileURLToPath(new URL('../../kepos-core/target/release/kepos-project', import.meta.url))

function inspect(home, question, prior, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      scanner,
      [],
      { env: { HOME: home }, signal, timeout: 8000, maxBuffer: 65536 },
      (error, output) => {
        if (!error) {
          try {
            const result = JSON.parse(output)
            if (result.type === 'other') return resolve()
            if (result.type === 'clarify' && typeof result.text === 'string') return resolve(result)
            if (
              result.type === 'ready' &&
              typeof result.text === 'string' &&
              typeof result.binding?.root === 'string' &&
              typeof result.binding?.identity === 'string' &&
              typeof result.system === 'string' &&
              (result.prompt === null ||
                (typeof result.prompt === 'string' && Buffer.byteLength(result.prompt) <= 7200))
            )
              return resolve(result)
          } catch {
            /* Do not expose private diagnostic data. */
          }
        }
        reject(new CoreTransportError())
      },
    )
    child.stdin.on('error', () => reject(new CoreTransportError()))
    child.stdin.end(JSON.stringify({ question, prior }))
  })
}

export function projectReviews(home, chats) {
  const grants = new Map()
  function prune(id, view) {
    for (const [key, grant] of grants) {
      if (grant.id !== id) continue
      if (
        view.deleted ||
        (grant.branch !== 'root' && !view.branches.some((b) => b.id === grant.branch)) ||
        (grant.branch === view.branch && !view.turns.some((t) => t.id === grant.turn))
      )
        grants.delete(key)
    }
  }
  async function prepare(data, signal) {
    // This cheap filter can only skip a scan. Rust checks the full grammar.
    if (!/проект|репозитор|репу|папку|project|repo/iu.test(data.question)) return
    const { id, branch, question } = data
    const key = id + '/' + branch
    if (grants.has(key)) prune(id, chats.edit('/read', { id, branch }))
    const result = await inspect(home, question, grants.get(key)?.binding, signal)
    if (!result) return
    if (result.type === 'clarify') {
      grants.delete(key)
      return result
    }
    return {
      ...result,
      bind(saved) {
        if (grants.size >= 64) grants.delete(grants.keys().next().value)
        grants.set(saved.id + '/' + branch, {
          ...saved,
          branch,
          binding: result.binding,
        })
      },
    }
  }
  return { prepare, prune }
}
