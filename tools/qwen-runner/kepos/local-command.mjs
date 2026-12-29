// Single-request workers use private pipes, an empty environment and fixed
// binaries. Never repeat a request after a missing or malformed response.
import { execFile, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CoreTransportError } from './core-wire.mjs'

const options = {
  shell: false,
  env: {},
  windowsHide: true,
  encoding: 'utf8',
  timeout: 8000,
  killSignal: 'SIGKILL',
  maxBuffer: 4 * 1024 * 1024,
}
export const check = (value) => {
  if (!value) throw new CoreTransportError()
}
export const key = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    throw new CoreTransportError()
  }
}

export function localCommand(name) {
  check(['memory', 'catalog'].includes(name))
  const binary = fileURLToPath(new URL('../../kepos-core/target/release/kepos-' + name, import.meta.url))
  function probe() {
    const result = spawnSync(binary, ['probe'], options)
    check(result.status === 0)
    const greeting = parse(result.stdout)
    check(greeting?.type === name && greeting.v === 1)
  }

  function request(command) {
    const data = JSON.stringify(command)
    const opts = command.type === 'release' ? { ...options, timeout: 30000 } : options
    return new Promise((resolve, reject) => {
      const child = execFile(binary, ['stdio'], opts, (error, text) => {
        if (error) return reject(new CoreTransportError())
        resolve(text)
      })
      child.stdin.on('error', () => reject(new CoreTransportError()))
      child.stdin.end(data)
    }).then(parse)
  }
  return { probe, request }
}
