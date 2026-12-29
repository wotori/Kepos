// Private I/O thread for the single synchronous SQLite writer. Exactly one
// command can be outstanding. Only a numeric acknowledgement crosses back to
// the transaction callback. Never forward diagnostics, SQL or a JSON excerpt.
import { spawn } from 'node:child_process'
import { parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const { dir, dev, ino, state, bootstrap } = workerData
const binary = fileURLToPath(new URL('../../kepos-core/target/release/kepos-writer', import.meta.url))
const child = spawn(binary, [bootstrap ? 'bootstrap' : 'serve', dev, ino], {
  cwd: dir,
  shell: false,
  env: {},
  stdio: ['pipe', 'pipe', 'ignore'],
})
const decoder = new TextDecoder('utf-8', { fatal: true })
let current,
  partial = Buffer.alloc(0),
  stopped = false
function stop() {
  if (stopped) return
  stopped = true
  // An acknowledged commit stays acknowledged even if the process exits
  // before the caller wakes up. Record death independently of the reply.
  Atomics.store(state, 2, 1)
  Atomics.compareExchange(state, 0, 0, -1)
  Atomics.notify(state, 0)
  parentPort.close()
  if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
}
for (const stream of [child, child.stdin, child.stdout]) stream.once('error', stop)
child.once('exit', stop)
child.stdout.once('end', stop)
parentPort.once('close', stop)
parentPort.on('message', (next) => {
  if (!next || stopped || current || Atomics.load(state, 0) !== 0) return stop()
  current = next
  child.stdin.write(next.line + '\n')
})
child.stdout.on('data', (chunk) => {
  if (!current || stopped || partial.length + chunk.length > 513) return stop()
  partial = Buffer.concat([partial, chunk])
  const end = partial.indexOf(10)
  if (end < 0) return
  if (end !== partial.length - 1) return stop()
  try {
    const reply = JSON.parse(decoder.decode(partial))
    const choice = Array.isArray(current.expected)
      ? current.expected.indexOf(reply.status)
      : reply.status === current.expected
        ? 0
        : -1
    if (
      reply.v !== 1 ||
      reply.seq !== current.seq ||
      Object.keys(reply).length !== 4 ||
      !Number.isSafeInteger(reply.value) ||
      reply.value < 0 ||
      reply.value > 0x7fffffff ||
      (choice < 0 && reply.status !== 'problem')
    )
      return stop()
    partial = Buffer.alloc(0)
    current = undefined
    Atomics.store(state, 1, reply.value)
    Atomics.store(state, 3, choice)
    if (Atomics.compareExchange(state, 0, 0, reply.status === 'problem' ? 2 : 1) !== 0) return stop()
    Atomics.notify(state, 0)
  } catch {
    stop()
  }
})
