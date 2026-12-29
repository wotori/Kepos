// Ekza owns inference, pairing and network policy. Kepos owns conversations,
// prompts and the UI. No import of a sibling checkout, worker or cloud client.
import {contextMeter,reserveContext} from './context-meter.mjs'
import {measured} from './power.mjs'
import {conversationServer} from '../talk.mjs'

export function ekzaServer(dir,gpu,access,{branchAgent=false,rust=false}={}){
  if(!access?.restricted||typeof access.authenticated!=='function'||typeof access.accepts!=='function'||
    typeof access.pair!=='function'||!access.origin)throw Error('Private session required')
  if(branchAgent && (branchAgent!==true || gpu.structured!==true || !Number.isSafeInteger(gpu.contextSize)))
    throw Error('Branch agent requires a structured personal GPU adapter.')
  if(typeof rust!=='boolean'||(rust&&(!Number.isSafeInteger(gpu.contextSize)||gpu.contextSize<1)))
    throw Error('Rust requires a bounded personal GPU context.')
  const id='ollama:'+gpu.model
  const name='Ekza GPU · '+gpu.model
  const discover=async()=>{
    await gpu.check()
    return [{id,name}]
  }
  const memory={async snapshot(){
    const active=await gpu.loaded()
    const rows=active?[{id,name,key:id,engine:'Ekza GPU',bytes:active.bytes,basis:'Ollama',
      reason:'Модель доступна другим приложениям на этом компьютере.'}]:[]
    return {rows,ollama:'online',llama:'unknown',processes:false}
  }}
  const generate=async(model,messages,signal,onText,maxTokens,meter,schema,reserve=reserveContext)=>{
    if(model!==id)throw Error('not_installed')
    let context
    if(rust||gpu.attachments===true||branchAgent){
      const window=await reserve(messages,gpu.contextSize,maxTokens??2048,undefined,signal)
      messages=window.messages
      maxTokens=window.limit
      if(meter?.context)context=contextMeter(meter.context,gpu.contextSize,window.input,window.limit,window.omitted,window.recalled)
    }
    const run=()=>gpu.generate(messages,{
      signal,onText:chunk=>{context?.add(chunk);onText(chunk)},maxTokens,threads:meter?.power.threads,
      think:!schema&&!!meter?.thinking,
      // Only a server-side tool defines the output schema. The transport
      // does not accept Ollama parameters, prompts or tools from the client.
      ...(branchAgent&&schema?{schema}:{}),
    })
    if(!meter)return run()
    let result
    const stats=await measured(meter.power,meter.report,async()=>{
      result=await run()
      return result?.tokens
    })
    return {...stats,usage:context?.finish(result?.promptTokens,result?.tokens),finishReason:result?.reason}
  }
  return conversationServer(dir,generate,'',memory,()=>{throw Error('private')},discover,{
    ...access,attachments:gpu.attachments===true,branchAgent:branchAgent===true,agentModel:id,
  },undefined,true,rust)
}
