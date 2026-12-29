// Local probes only. No executable path, port or process ID comes from the UI.
import {homedir,totalmem} from 'node:os'
import {basename,dirname} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {installed,localRequest,llamaDescriptor} from './local.mjs'

const run=promisify(execFile)
const options={timeout:2000,maxBuffer:4*1024*1024,env:{LC_ALL:'C',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}}
const key=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24)
const size=n=>Number.isSafeInteger(n)&&n>0?n:null
const short=name=>basename(name).replace(/(?:-\d+-of-\d+)?\.gguf$/i,'').replace(/[\x00-\x1f\x7f]/g,'').slice(0,180)

export function parseProcesses(table,listeners,uid,home){
  const hosts=[...listeners.matchAll(/^p(\d+)$/gm)]
  const listener=hosts.length===1&&/^n127\.0\.0\.1:8080$/m.test(listeners)?Number(hosts[0][1]):null
  const result=[]
  for(const line of table.split('\n')){
    const m=line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+\/llama-server)$/)
    if(!m||Number(m[2])!==uid||Number(m[1])<2)continue
    const pid=Number(m[1]),path=m[5]
    const brew=/^\/(?:opt\/homebrew|usr\/local)\/(?:Cellar\/llama\.cpp\/[\w.-]+\/)?bin\/llama-server$/.test(path)
    const bundled=path.toLowerCase().startsWith(home.toLowerCase()+'/documents/models/')&&
      path.endsWith('/llama-cpp/bin/llama-server')&&!path.includes('/../')
    result.push({pid,rss:size(Number(m[3])*1024),identity:key([pid,m[4],path]),listener:pid===listener,
      trusted:brew||bundled,name:bundled?basename(dirname(dirname(dirname(path)))):'llama-server'})
  }
  return result
}

export async function inspectProcesses(){
  if(process.platform!=='darwin')throw Error('processes')
  const [status,ports]=await Promise.all([
    run('/bin/ps',['-ax','-o','pid=,uid=,rss=,lstart=,comm='],options),
    run('/usr/sbin/lsof',['-nP','-iTCP:8080','-sTCP:LISTEN','-Fpn'],options).catch(()=>null)
  ])
  return parseProcesses(status.stdout,ports?.stdout||'',process.getuid(),homedir())
}
const busy='Модель занята. Дождитесь окончания работы.'
const unknown='Не удалось подтвердить безопасную остановку. Используйте окно запуска модели.'
const stale='Список моделей изменился. Обновите его.'
const probeState=error=>error.cause?.code==='ECONNREFUSED'?'offline':'unknown'

export function memoryService({request=localRequest,inspect=inspectProcesses,terminate=pid=>process.kill(pid,'SIGTERM'),wait=delay}={}){
  const probe=async path=>{
    try{return await request(path,null,1800)}
    catch(error){return {failed:probeState(error)}}
  }
  async function snapshot(){
    const [llama,ollama,procs]=await Promise.all([
      probe('/v1/models'),probe('/api/ps'),inspect().catch(()=>null)
    ])
    const owner=procs?.find(p=>p.listener)
    const entries=Array.isArray(llama.data)?llama.data.filter(m=>typeof m?.id==='string'):[]
    const rows=[]
    if(entries.length){
      const m=entries[0]
      let reason=''
      if(!owner?.trusted||entries.length!==1)reason=unknown
      else{
        const slots=await probe('/slots')
        if(!Array.isArray(slots)||!slots.length||!slots.every(s=>typeof s?.is_processing==='boolean'))reason=unknown
        else if(slots.some(s=>s.is_processing))reason=busy
      }
      rows.push({id:'llama',key:key(['llama',owner?.identity,m.id]),name:llamaDescriptor(m.id).name.slice('llama.cpp · '.length),engine:'llama.cpp · 8080',
        bytes:owner?.rss||null,weights:size(m.meta?.size),basis:'RSS процесса',reason})
    }
    for(const p of procs||[]){
      if(p.listener&&entries.length)continue
      rows.push({id:'process:'+p.identity,key:p.identity,name:short(p.name),engine:'llama.cpp · '+(p.listener?'запуск':'другой процесс'),
        bytes:p.rss,basis:'RSS процесса',reason:unknown})
    }
    if(Array.isArray(ollama.models)){
      for(const m of ollama.models){
        if(!m||typeof m.name!=='string')continue
        const local=installed([m]).length===1&&!m.details?.remote_host
        rows.push({id:'ollama:'+m.name,key:key(['ollama',m.name,m.digest]),name:short(m.name),engine:'Ollama',
          bytes:size(m.size),basis:'по данным Ollama',reason:local?'':unknown})
      }
    }
    return {total:totalmem(),rows,ollama:Array.isArray(ollama.models)?'online':ollama.failed||'unknown',
      llama:Array.isArray(llama.data)?'online':llama.failed||'unknown',processes:procs!==null}
  }
  async function release({id,key:expected}){
    const state=await snapshot()
    const row=state.rows.find(r=>r.id===id&&r.key===expected)
    if(!row)throw Error(stale)
    if(row.reason)throw Error(row.reason)
    if(id==='llama'){
      const procs=await inspect()
      const proc=procs.find(p=>p.listener&&p.trusted)
      if(!proc)throw Error(stale)
      const model=await probe('/v1/models')
      if(model.data?.length!==1||key(['llama',proc.identity,model.data[0].id])!==expected)throw Error(stale)
      const slots=await probe('/slots')
      if(!Array.isArray(slots)||!slots.length||!slots.every(s=>s?.is_processing===false))throw Error(busy)
      const current=(await inspect()).find(p=>p.listener&&p.trusted)
      if(current?.identity!==proc.identity)throw Error(stale)
      terminate(current.pid)
      for(let i=0;i<20;i++){
        await wait(250)
        if(!(await inspect()).some(p=>p.identity===proc.identity))return
      }
    }else if(id.startsWith('ollama:')){
      const model=id.slice(7)
      const result=await request('/api/generate',{model,keep_alive:0,stream:false},15000)
      if(result?.done!==true)throw Error('Ollama не подтвердила выгрузку.')
      for(let i=0;i<20;i++){
        await wait(250)
        const list=await probe('/api/ps')
        if(Array.isArray(list.models)&&!list.models.some(m=>m.name===model))return
      }
    }
    throw Error('Выгрузка пока не подтверждена. Обновите список.')
  }
  return {snapshot,release}
}

export function needsConfirmation(state,model){
  return state.rows.length>0&&!state.rows.some(r=>r.id===model)
}

export function describeMemory(state){
  const amount=bytes=>bytes?(bytes/2**30).toFixed(1)+' ГиБ':'нет данных'
  const status={online:'доступен',offline:'выключен',unknown:'нет данных'}
  const lines=['Kepos · ОЗУ '+amount(state.total)+' · Сервер llama.cpp '+status[state.llama]+' · Сервер Ollama '+status[state.ollama]]
  if(!state.processes)lines.push('Список процессов недоступен.')
  if(!state.rows.length)lines.push('Загруженных моделей не обнаружено.')
  for(const r of state.rows){
    lines.push(r.engine+' · '+r.name+' · '+amount(r.bytes)+' ('+r.basis+')'+(r.weights?' · веса '+amount(r.weights):''))
    lines.push('  '+(r.reason||'make unload MODEL='+r.id))
  }
  lines.push('RSS не включает все буферы GPU. Размер весов не равен занятой памяти.')
  return lines.join('\n')
}

async function main(){
  const service=memoryService()
  const state=await service.snapshot()
  const mode=process.argv[2]
  if(mode==='--memory'){console.log(describeMemory(state));return}
  const all=mode==='--unload-all'
  const targets=state.rows.filter(r=>all||mode==='--unload'&&r.id===process.env.MODEL)
  if(!targets.length){
    console.log(describeMemory(state))
    if(!all)throw Error('Укажите точный идентификатор из make memory.')
    return
  }
  for(const row of targets){
    try{await service.release(row);console.log('Выгружена · '+row.name)}
    catch(error){console.error(row.name+' · '+error.message);process.exitCode=1}
  }
  console.log(describeMemory(await service.snapshot()))
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(error=>{console.error(error.message);process.exitCode=1})
