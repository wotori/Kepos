import {spawn} from 'node:child_process'
import {availableParallelism} from 'node:os'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import profiles from '../../kepos-core/src/library/power.json' with {type:'json'}

export function budget(mode='standard', requested, cpus=availableParallelism()){
  if(typeof mode!=='string'||!Object.hasOwn(profiles,mode))throw Error('power')
  const {tokens,threads}=profiles[mode]
  return {
    mode,
    limit:tokens?Math.min(requested??tokens,tokens):requested,
    threads:threads==='all'?cpus:threads?Math.min(cpus,threads):undefined,
  }
}

// The helper receives no chat content, model identifiers or credentials.
export async function beginMeter(report){
  let fallbackStart=performance.now()
  const fallback=()=>({seconds:(performance.now()-fallbackStart)/1000,samples:0})
  if(!['darwin','linux'].includes(process.platform))return fallback
  const path=fileURLToPath(new URL('../../power/sensors.py',import.meta.url))
  const child=spawn('/usr/bin/python3',['-I','-u',path],{
    stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin'}
  })
  let ready,finish,final,closed=false
  const started=new Promise(resolve=>{ready=resolve})
  const done=new Promise(resolve=>{finish=resolve})
  const exit=()=>{closed=true;ready(false);finish()}
  child.once('error',exit)
  child.once('close',exit)
  child.stdin.on('error',()=>{})
  const reader=createInterface({input:child.stdout})
  reader.on('line',line=>{
    let point
    try{point=JSON.parse(line)}catch{return}
    if(point.ready)ready(true)
    if(point.live)report(point.live)
    if(point.final)final=point.final
  })
  const timeout=setTimeout(()=>ready(false),1000)
  const running=await started
  clearTimeout(timeout)
  fallbackStart=performance.now()
  if(!running){
    if(!closed)child.kill()
    return fallback
  }
  return async()=>{
    const missing=fallback()
    child.stdin.end()
    const timer=setTimeout(()=>{if(!closed)child.kill();finish()},600)
    await done
    clearTimeout(timer)
    return final??missing
  }
}

export async function measured(power,report,run,start=beginMeter){
  const stop=await start(live=>report?.({...live,mode:power.mode}))
  let tokens,stats
  try{tokens=await run()}
  finally{stats=await stop()}
  const usage=Number.isSafeInteger(tokens)&&tokens>0?{tokens}:{}
  return {energy:{...stats,...usage,mode:power.mode}}
}
