// A fresh process per boot. Only inference and model discovery are synthetic.
// Never start without the parent test and its isolated profile.
import { once } from 'node:events'
import { join } from 'node:path'
import { conversationServer } from '../../../qwen-runner/talk.mjs'

if (!process.send || !process.env.HOME || !['hybrid', 'legacy'].includes(process.argv[2])) {
  throw Error('Run the host switch test')
}
const home = process.env.HOME
const hybrid = process.argv[2] === 'hybrid'
const memory = { snapshot: async () => ({ rows: [{ id: 'llama', key: 'test' }] }) }
const discover = async () => [{ id: 'llama', name: 'Test model', file: 'fixture.gguf' }]
const generate = async (_model, messages, signal, emit) => {
  const question = messages.at(-1).content
  process.send({ question })
  emit('Ответ ')
  if (question === 'interrupt') {
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
  }
  emit(question)
  return { finishReason: 'stop', usage: { input: 20, output: 4, estimated: false } }
}
const app = conversationServer(
  join(home, 'conversations'),
  generate,
  '',
  memory,
  undefined,
  discover,
  null,
  home,
  true,
  hybrid,
)
app.server.listen(0, '127.0.0.1')
await once(app.server, 'listening')
process.send({ url: app.url() })
process.once('disconnect', () => {
  app.stop()
  app.server.close()
  app.server.closeAllConnections()
})
