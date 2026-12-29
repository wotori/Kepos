// Real pipes and native reservation. An injected child records the protocol
// without listening on either of the user's model ports.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { llamaDescriptor } from '../../qwen-runner/local.mjs'
import { CoreTransportError } from '../../qwen-runner/kepos/core-wire.mjs'
import {
  checkInferenceBinary,
  createLocalInference,
  localInference,
} from '../../qwen-runner/kepos/local-inference.mjs'

const messages = [
  { role: 'system', content: 'private-system' },
  { role: 'user', content: 'private-question 🌱' },
]
const mock = String.raw`
const mode=process.argv[1]
const send=x=>process.stdout.write(JSON.stringify(x)+'\n')
send({type:'inference_worker',v:1})
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const c=JSON.parse(line)
 if(c.type==='select'){
   const llama=c.id.startsWith('llama:')
   return send({type:'connected',identity:{model:llama?'local.gguf':'local',digest:llama?null:mode==='changed'?'other':'abc',capacity:llama?4096:8192,supported:true}})
 }
 if(c.type==='count')return send({type:'counted',tokens:130})
 if(c.type==='prepare')return send({type:'inference_ready',limit:c.options.limit,structured:c.options.structured,threads:null,thinking:mode==='badPlan'})
 if(c.type!=='generate')process.exit(2)
 const frame={type:'provider_events',events:mode==='preview'?[{kind:'preview',text:'private'}]:[{kind:'text',text:'🌳'}],outcome:null}
 send(frame)
 if(mode==='stall')return
 if(mode!=='cut')send({type:'provider_events',events:[],outcome:{status:'done',prompt:130,tokens:2,reason:'stop'}})
 if(mode==='tail')send(frame)
 process.stdout.end(()=>process.exit(mode==='nonzero'?1:0))
})
`
function fixture(mode) {
  const commands = [],
    workers = []
  const generate = createLocalInference((path, args, options) => {
    assert.equal(basename(path), 'kepos-infer')
    assert.deepEqual(args, ['stdio'])
    assert.deepEqual(options.env, {})
    assert.equal(options.shell, false)
    const child = spawn(process.execPath, ['-e', mock, mode], options)
    workers.push(child)
    const write = child.stdin.write.bind(child.stdin)
    child.stdin.write = (line, ...rest) => {
      commands.push(JSON.parse(line))
      return write(line, ...rest)
    }
    return child
  })
  return { commands, workers, generate }
}

test('real executable responds without starting a model, refuses cloud selectors and stops at parent EOF', async (t) => {
  checkInferenceBinary()
  await assert.rejects(
    localInference('ollama:cloud-fixture', messages, t.signal, () => assert.fail()),
    { message: 'not_installed' },
  )
  const worker = spawn(fileURLToPath(new URL('../target/release/kepos-infer', import.meta.url)), ['stdio'], {
    env: {},
  })
  t.after(() => worker.kill())
  const closed = once(worker, 'close')
  const lines = createInterface({ input: worker.stdout })
  const [first] = await once(lines, 'line')
  assert.deepEqual(JSON.parse(first), { type: 'inference_worker', v: 1 })
  worker.stdin.end()
  assert.equal((await closed)[0], 1)
})

test('verified llama identity precedes counting, and a structured call only sends its schema after the plan', async (t) => {
  const { commands, workers, generate } = fixture('llama')
  const schema = { type: 'object', properties: { word: { type: 'string' } } }
  const out = []
  const response = await generate(
    llamaDescriptor('local.gguf').id,
    messages,
    t.signal,
    (s) => out.push(s),
    256,
    undefined,
    schema,
  )
  assert.deepEqual(out, ['🌳'])
  assert.deepEqual(response.usage, { input: 130, output: 2, estimated: false })
  assert.deepEqual(
    commands.map((x) => x.type),
    ['select', 'count', 'prepare', 'generate'],
  )
  assert.deepEqual(commands[0], { type: 'select', id: llamaDescriptor('local.gguf').id, vision: false })
  assert.deepEqual(
    commands[1].parts,
    messages.map((m) => m.content),
  )
  assert.equal(commands[2].options.preview, false)
  assert.deepEqual(commands.at(-1).payload, { messages, schema })
  assert.equal(workers[0].exitCode, 0)
})

test('ollama vision media and a split JS surrogate survive one authorized generation', async (t) => {
  const { commands, generate } = fixture('ok')
  await generate(
    'ollama:local',
    [{ role: 'user', content: 'text\ud800', images: ['aW1hZ2U='] }],
    t.signal,
    () => {},
    256,
  )
  assert.deepEqual(commands[0], { type: 'select', id: 'ollama:local', vision: true })
  assert.deepEqual(
    commands.map((x) => x.type),
    ['select', 'prepare', 'generate'],
  )
  assert.doesNotMatch(JSON.stringify(commands.slice(0, 2)), /text|aW1hZ2U=/)
  assert.deepEqual(commands.at(-1).payload.messages, [
    { role: 'user', content: 'text�', images: ['aW1hZ2U='] },
  ])
})

test('a different server model never receives prompt data, even for tokenization', async (t) => {
  const { commands, generate } = fixture('llama')
  await assert.rejects(
    generate(llamaDescriptor('other.gguf').id, messages, t.signal, () => {}),
    { message: 'model_changed' },
  )
  assert.deepEqual(
    commands.map((x) => x.type),
    ['select'],
  )
})

test('a forged inference plan or binding mismatch cannot start the POST', async (t) => {
  for (const mode of ['badPlan', 'changed']) {
    const { commands, generate } = fixture(mode)
    await assert.rejects(
      generate('ollama:local', messages, t.signal, () => {}, 256, {
        bindModel: (identity) => {
          if (identity !== 'ollama:local:abc') throw new Error('mismatch')
        },
      }),
      mode === 'changed' ? /mismatch/ : CoreTransportError,
    )
    assert.ok(!commands.some((c) => c.type === 'generate'))
    assert.doesNotMatch(JSON.stringify(commands), /private/)
  }
})

test('no replay after a partial answer, trailing frame, hidden-channel violation or unclean exit', async (t) => {
  for (const mode of ['cut', 'tail', 'preview', 'nonzero']) {
    const { commands, workers, generate } = fixture(mode)
    const out = []
    await assert.rejects(
      generate('ollama:local', messages, t.signal, (s) => out.push(s), 256),
      CoreTransportError,
    )
    assert.equal(workers.length, 1)
    assert.equal(commands.filter((c) => c.type === 'generate').length, 1)
    assert.doesNotMatch(JSON.stringify(out), /private/)
  }
})

test('abort terminates the worker before returning and never sends another request', async () => {
  const controller = new AbortController()
  const { commands, workers, generate } = fixture('stall')
  await assert.rejects(
    generate('ollama:local', messages, controller.signal, () => controller.abort(), 256),
    { name: 'AbortError' },
  )
  assert.equal(workers[0].signalCode, 'SIGKILL')
  assert.equal(commands.filter((c) => c.type === 'generate').length, 1)
})
