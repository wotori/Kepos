// Ekza owns inference, pairing and network policy. Kepos owns conversations,
// prompts and the UI. No import of a sibling checkout, worker or cloud client.
import {measured} from './power.mjs'
import {conversationServer} from '../talk.mjs'

export function ekzaServer(dir,gpu,access){
  if(!access?.restricted||typeof access.authenticated!=='function'||typeof access.accepts!=='function'||
    typeof access.pair!=='function'||!access.origin)throw Error('Private session required')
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
  const generate=(model,messages,signal,onText,maxTokens,meter)=>{
    if(model!==id)throw Error('not_installed')
    const run=()=>gpu.generate(messages,{signal,onText,maxTokens,threads:meter?.power.threads,think:!!meter?.thinking})
    if(!meter)return run()
    return measured(meter.power,meter.report,async()=>(await run())?.tokens)
  }
  return conversationServer(dir,generate,'',memory,()=>{throw Error('private')},discover,access)
}
