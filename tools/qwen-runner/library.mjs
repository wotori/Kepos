import {homedir} from 'node:os'
import {join,basename,isAbsolute,resolve} from 'node:path'
import {lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {opendir,open,stat} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {createConnection} from 'node:net'
import {setTimeout as delay} from 'node:timers/promises'
import {localRequest,llamaDescriptor} from './local.mjs'

export function defaults() {
  return [...new Set([join(homedir(),'Documents/models'),process.env.LLAMA_CACHE,
    join(homedir(),'Library/Caches/llama.cpp'),join(homedir(),'.cache/llama.cpp'),
    process.platform==='linux'&&join(homedir(),'.local/share/kepos/models')].filter(Boolean))]
}

export function folders(value) {
  if(!Array.isArray(value)||value.length>16) throw Error('folders')
  return [...new Set(value.map(item=>{
    if(typeof item!=='string'||item.length>1024||/[\x00-\x1f]/.test(item))throw Error('folders')
    const path=item.replace(/^~\//,homedir()+'/')
    if(!isAbsolute(path)||resolve(path)==='/') throw Error('folders')
    return resolve(path)
  }))]
}

export async function catalog(roots) {
  const found=new Map(),missing=[]
  let budget=6000
  async function walk(dir,depth) {
    if(depth>5||budget<=0||found.size>=150)return
    for await(const entry of await opendir(dir)){
      if(--budget<0||found.size>=150)break
      if(entry.name.startsWith('.')||entry.isSymbolicLink())continue
      const path=join(dir,entry.name)
      if(entry.isDirectory()){
        try{await walk(path,depth+1)}catch{}
      }else if(entry.isFile()&&/\.gguf$/i.test(entry.name)&&!/(?:mmproj|lora|adapter|vocab|projector)/i.test(entry.name)){
        const split=entry.name.match(/-(\d+)-of-(\d+)\.gguf$/i)
        if(split&&Number(split[1])!==1)continue
        let fd
        try{
          fd=await open(path,'r')
          const head=Buffer.alloc(4)
          await fd.read(head,0,4,0)
          if(head.toString()!=='GGUF')continue
          const id=createHash('sha256').update(path).digest('hex').slice(0,24)
          found.set(id,{id,path,name:basename(path).replace(/(?:-\d+-of-\d+)?\.gguf$/i,'')})
        }catch{}finally{await fd?.close()}
      }
    }
  }
  for(const dir of roots) {
    try{await walk(dir,0)}catch{missing.push(dir)}
  }
  return {roots,missing,models:[...found.values()],limited:budget<=0||found.size>=150}
}

function occupied() {
  return new Promise(resolve=>{
    const client=createConnection(8080,'127.0.0.1')
    client.once('connect',()=>{client.destroy();resolve(true)})
    client.once('error',e=>resolve(e.code!=='ECONNREFUSED'))
  })
}

// Only the desktop-configured launcher may run. A GGUF directory is data,
// never a source of executable commands. Associate a known split file with
// its launcher so a plain llama-server start cannot lose the adapter.
function profile(launcher, files) {
  if(!launcher || !isAbsolute(launcher))return
  let source
  try{
    const info=lstatSync(launcher,{throwIfNoEntry:false})
    if(!info?.isFile()||info.size>65536)return
    source=readFileSync(launcher,'utf8')
  }catch{return}
  const candidates=files.filter(file=>{
    const name=basename(file.path)
    const at=source.indexOf(name)
    return at>=0 && (!at || /[\s/"'=]/.test(source[at-1])) && /[\s"']/.test(source[at+name.length]??' ')
  })
  return {launcher,file:candidates.length===1?candidates[0]:undefined,
    zsh:/^#!\s*\/bin\/zsh\b/.test(source),lora:source.includes('--lora')}
}

// Pass the path as one argument even when it contains spaces. Never type
// commands into Terminal or source interactive startup files (Oh My Zsh).
function launchProfile(preset,options,launch){
  return preset.zsh?launch('/bin/zsh',['-f',preset.launcher],options):launch(preset.launcher,[],options)
}

// A standalone task may finish before the next task needs this server.
export function startTaskModel(launcher){
  const preset=profile(launcher,[])
  if(!preset)return
  const child=launchProfile(preset,{detached:true,stdio:'ignore'},spawn)
  child.once('error',()=>{}) // The task runner checks readiness and reports unavailability.
  child.unref()
}

function desktopOptions(ready, files, preset) {
  const running=ready.find(m=>m.id.startsWith('llama:'))
  const active=running?.file || (preset?.file && running?.name==='llama.cpp · '+preset.file.name ? preset.file.id : '')
  const options=ready.map(m=>m===running && active ? {...m,file:active} : m)
  for(const file of files){
    if(file.id===active)continue
    const repair=preset?.file?.id===file.id && preset.lora
    options.push({id:'gguf:'+file.id,load:file.id,name:'GGUF · '+file.name+(repair?' + LoRA':'')})
  }
  if(preset&&!preset.file&&!running)options.push({id:'launcher',load:'launcher',name:'Qwen · start.command'})
  return options
}

// Only servers started by the Linux laptop launcher use the smaller CPU profile.
export function ggufRuntime(lite,home=homedir()){
  const bundled=join(home,'.local/share/kepos/llama-b13735/llama-server')
  const linux=[join(home,'.local/bin/llama-server'),'/usr/local/bin/llama-server','/usr/bin/llama-server']
  return {
    candidates:lite?[bundled,...linux]:[...linux,bundled],
    flags:lite?['--ctx-size','2048','--threads','2','--threads-batch','2','--gpu-layers','0',
      '--batch-size','128','--ubatch-size','64','--no-warmup']:['--ctx-size','8192']
  }
}

export function library(base,launcher='',{launch=spawn,probe=localRequest,portBusy=occupied,timeout=180000,scan=catalog}={}) {
  const config=join(base,'folders.json')
  let owned=null,loading=false
  function roots() {
    try {
      const file=lstatSync(config)
      if(file.isFile()&&file.size<65536)return folders(JSON.parse(readFileSync(config,'utf8')))
    } catch {}
    return defaults()
  }
  function stop(){
    if(owned&&owned.exitCode===null&&!owned.killed)owned.kill('SIGTERM')
  }
  return {
    stop,
    async options(ready) {
      const {models}=await scan(roots())
      return desktopOptions(ready,models,profile(launcher,models))
    },
    async settings(value) {
      if(value!==undefined) {
        const temp=join(base,'.'+randomUUID())
        writeFileSync(temp,JSON.stringify(folders(value)),{mode:0o600,flag:'wx'})
        renameSync(temp,config)
      }
      return {...await scan(roots()),defaults:defaults(),owned:owned?.modelId||'',
        ollama:process.env.OLLAMA_MODELS||join(homedir(),'.ollama/models')}
    },
    async start(id,disconnected=new AbortController().signal){
      if(loading||owned)throw Error('occupied')
      loading=true
      let child
      try{
        const {models}=await scan(roots())
        const preset=profile(launcher,models)
        const selected=id===undefined?preset?.file:models.find(m=>m.id===id)
        const custom=preset && (id===undefined||preset.file?.id===id)
        if(!selected&&!custom)throw Error('model')
        if(await portBusy())throw Error('occupied')
        disconnected.throwIfAborted()
        const env={PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:homedir()}
        const options={stdio:['ignore','ignore','pipe'],env}
        if(custom){
          child=launchProfile(preset,options,launch)
        }else{
          const linux=process.platform==='linux'
          const runtime=ggufRuntime(linux&&process.env.KEPOS_LITE==='1')
          const candidates=linux?runtime.candidates:['/opt/homebrew/bin/llama-server','/usr/local/bin/llama-server']
          const binary=candidates.find(p=>lstatSync(p,{throwIfNoEntry:false}))
          if(!binary||!(await stat(selected.path)).isFile())throw Error('binary')
          const alias='kepos-'+selected.id+'-'+selected.name.replace(/[,\x00-\x1f]/g,'_').slice(0,125)
          child=launch(binary,['--offline','--no-webui','--no-agent','--host','127.0.0.1',
            '--port','8080','--cors-origins','localhost','--parallel','1',...runtime.flags,
            '--alias',alias,'--model',selected.path],options)
        }
        let failure='exit'
        child.stderr.on('data',data=>{
          if(/out of memory|failed to allocate|cannot allocate memory/i.test(data))failure='memory'
          else if(/no such file|failed to open/i.test(data))failure='missing'
        })
        child.modelId=selected?.id
        owned=child
        const clear=()=>{if(owned===child)owned=null}
        child.once('exit',clear)
        child.once('error',()=>{failure='binary';clear()})
        const signal=AbortSignal.any([disconnected,AbortSignal.timeout(timeout)])
        while(owned===child&&!child.killed){
          signal.throwIfAborted()
          const health=await probe('/health',null,1500).catch(()=>null)
          if(health?.status==='ok'){
            const raw=(await probe('/v1/models',null,1800).catch(()=>null))?.data?.[0]?.id
            if(raw && owned===child && !child.killed){
              signal.throwIfAborted()
              const model=llamaDescriptor(raw)
              if(selected){
                const matches=custom
                  ?basename(raw)===basename(selected.path)||raw===selected.name
                  :model.file===selected.id
                if(!matches)throw Error('mismatch')
              }
              return {...model,file:selected?.id}
            }
          }
          await delay(500,undefined,{signal})
        }
        throw Error(failure)
      }catch(error){
        if(child&&owned===child)stop()
        if(error.name==='TimeoutError'||error.name==='AbortError')throw Error('timeout')
        throw error
      }finally{loading=false}
    }
  }
}
