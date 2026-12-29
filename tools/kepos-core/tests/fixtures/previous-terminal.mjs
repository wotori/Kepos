// Test-only adapter for comparisons against the previous host. No CLI.
import {mkdirSync,lstatSync} from 'node:fs'
import {history} from '../../../qwen-runner/history.mjs'
import {available,streamChat} from '../../../qwen-runner/local.mjs'
import {localInference} from '../../../qwen-runner/kepos/local-inference.mjs'
import {discoverLocal} from '../../../qwen-runner/kepos/local-catalog.mjs'
import {localMemory} from '../../../qwen-runner/kepos/local-memory.mjs'
import {memoryService} from '../../../qwen-runner/memory.mjs'
import {modelRuntime} from '../../../qwen-runner/kepos/runtime.mjs'
import {bindCore} from '../../../qwen-runner/kepos/core-transport.mjs'
import {createOwnerCore} from '../../../qwen-runner/kepos/core-slot.mjs'
import {observeJobs} from '../../../qwen-runner/kepos/job-monitor.mjs'
import {queueLink} from '../../../qwen-runner/kepos/queue-link.mjs'
import {liveLink} from '../../../qwen-runner/kepos/live-link.mjs'
import {libraryAPI,libraryRoute} from '../../../qwen-runner/kepos/library-api.mjs'
import {createHistoryReader} from '../../../qwen-runner/kepos/core-store.mjs'

export function terminalBridge(dir,{rust=false,generate=rust===true?localInference:streamChat,discover=rust===true?discoverLocal:available,memory=rust===true?localMemory():memoryService(),ownerCore}={}){
  mkdirSync(dir,{mode:0o700,recursive:true})
  if(!lstatSync(dir).isDirectory())throw Error('invalid storage')
  const chats=history(dir,{rust:rust===true})
  let core,reader,runtime
  try{
    core=rust===true?(ownerCore??createOwnerCore(dir)):null
    reader=core?createHistoryReader(dir,chats):null
    runtime=modelRuntime({chats,models:{stop(){}},memory,generate,discover,desktop:false,rust:rust===true,slot:core?.slot,reader})
  }catch(error){
    reader?.stop();core?.stop();chats.close()
    throw error
  }
  const books=libraryAPI(chats,reader)
  async function request(route,data,signal,emit){
    if(libraryRoute(route))return books(route,route==='/graph'?{...data,withThoughts:true}:data,signal)
    switch(route){
      case '/catalog':{
        if(!core)return runtime.catalog()
        const queue=await queueLink(dir,signal)
        if(queue.live===1){
          const menu=await queueLink(dir,signal,undefined,true)
          if(!menu.models)return {status:503}
          return {...await runtime.catalog(menu.models),jobMonitor:1,queueChat:1,liveChat:1,loaded:menu.loaded}
        }
        return {...await runtime.catalog(),jobMonitor:1,...(queue.version===1?{queueChat:1}:{})}
      }
      case '/queue-chat':return core&&data?queueLink(dir,signal,data):{status:403}
      case '/live-chat':return core&&data?liveLink(dir,signal,data,emit):{status:403}
      case '/jobs':
        if(!core||data?.action!=='list'||Object.keys(data).length!==1)return {status:403}
        return observeJobs(chats.tasks,signal)
      case '/memory':return runtime.snapshot()
      case '/send':{
        const result=await runtime.foreground(route,data,signal,()=>emit)
        if(result.streamed)return {}
        return {status:result.status,error:result.error}
      }
      default:return {status:403}
    }
  }
  return {request:bindCore(core,request),close(){try{runtime.stop()}finally{reader?.stop();core?.stop();chats.close()}}}
}
