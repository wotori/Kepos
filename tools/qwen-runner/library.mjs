import {homedir} from 'node:os'
import {join,basename,isAbsolute,resolve} from 'node:path'
import {lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {opendir,open,stat} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {createConnection} from 'node:net'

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

export function library(base) {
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
    async settings(value) {
      if(value!==undefined) {
        const temp=join(base,'.'+randomUUID())
        writeFileSync(temp,JSON.stringify(folders(value)),{mode:0o600,flag:'wx'})
        renameSync(temp,config)
      }
      return {...await catalog(roots()),defaults:defaults(),owned:owned?.modelId||'',
        ollama:process.env.OLLAMA_MODELS||join(homedir(),'.ollama/models')}
    },
    async start(id){
      if(loading||owned) throw Error('occupied')
      loading=true
      try{
        const selected=(await catalog(roots())).models.find(m=>m.id===id)
        if(!selected)throw Error('model')
        if(await occupied())throw Error('occupied')
        const candidates=process.platform==='linux'
          ?[join(homedir(),'.local/bin/llama-server'),'/usr/local/bin/llama-server','/usr/bin/llama-server']
          :['/opt/homebrew/bin/llama-server','/usr/local/bin/llama-server']
        const binary=candidates.find(p=>lstatSync(p,{throwIfNoEntry:false}))
        if(!binary||!(await stat(selected.path)).isFile())throw Error('binary')
        const child=spawn(binary,['--offline','--no-webui','--no-agent','--host','127.0.0.1',
          '--port','8080','--cors-origins','localhost','--parallel','1','--ctx-size','8192','--model',selected.path],
          {stdio:'ignore',env:{PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',HOME:homedir()}})
        child.modelId=id
        owned=child
        child.once('exit',()=>{if(owned===child)owned=null})
        await new Promise((ok,fail)=>{
          child.once('spawn',ok)
          child.once('error',()=>{owned=null;fail(Error('binary'))})
        })
      }finally{loading=false}
    }
  }
}
