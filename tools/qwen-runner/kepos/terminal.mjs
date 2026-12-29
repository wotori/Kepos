// Local terminal transport. One private child per UI, no listening socket,
// browser credential, file service, agent or background task recovery.
import {mkdirSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {pathToFileURL} from 'node:url'
import {history} from '../history.mjs'
import {available,streamChat} from '../local.mjs'
import {memoryService} from '../memory.mjs'
import {dataDirectory} from './desktop.mjs'
import {failureMessage} from './http.mjs'
import {ProjectError} from './projects.mjs'
import {modelRuntime} from './runtime.mjs'
import {bindCore,CoreTransportError} from './core-transport.mjs'
import {createOwnerCore} from './core-slot.mjs'
import {observeJobs} from './job-monitor.mjs'
import {queueLink} from './queue-link.mjs'
import {liveLink} from './live-link.mjs'
import {projectGraph} from './core-graph.mjs'
import {checkHistoryBinary,createHistoryReader} from './core-store.mjs'
import {checkWriterBinary} from './core-writer.mjs'

export function terminalBridge(dir,{generate=streamChat,discover=available,memory=memoryService(),rust=false,ownerCore}={}){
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
  async function request(route,data,signal,emit){
    switch(route){
      case '/sessions':return reader?reader.sessions(signal):chats.sessions()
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
      case '/search':return {hits:reader?await reader.search(data.query,signal):chats.search(data.query)}
      case '/projects':return chats.project(data)
      case '/graph':return reader?reader.graph(data.id,true,signal,projectGraph):chats.graph(data.id,true)
      case '/read':return reader?reader.read(data,signal):chats.edit(route,data)
      case '/branch':case '/note':case '/rename':case '/directions':
        return chats.edit(route,data)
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

async function serve(){
  process.umask(0o077)
  const rust=process.argv.slice(2).includes('--rust')
  const write=value=>process.stdout.write(JSON.stringify(value)+'\n')
  const coreError='Ядро Rust недоступно. Выполните make kepos-core и повторите запуск.'
  const dir=join(dataDirectory(),'conversations')
  const ownerCore=rust?createOwnerCore(dir):null
  if(ownerCore){
    try{checkHistoryBinary();checkWriterBinary();await ownerCore.checkCore()}catch{
      ownerCore.stop()
      write({body:{error:coreError}})
      process.exitCode=1
      return
    }
  }
  let bridge
  try{bridge=terminalBridge(dir,{rust,ownerCore})}
  catch(error){ownerCore?.stop();throw error}
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity})
  const controller=new AbortController()
  lines.once('close',()=>controller.abort())
  try{
    for await(const line of lines){
      try{
        const {route,data}=JSON.parse(line)
        const body=await bridge.request(route,data,controller.signal,event=>write({event}))
        write({body})
      }catch(error){
        const message=error instanceof CoreTransportError&&!error.code?coreError:
          error instanceof ProjectError?error.message:failureMessage(error)
        write({body:{error:message}})
      }
    }
  }finally{bridge.close()}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)await serve()
