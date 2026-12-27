import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {library} from '../library.mjs'
import {llamaDescriptor,streamChat} from '../local.mjs'
import {modelRuntime} from './runtime.mjs'

const file='Qwen-00001-of-00002.gguf'
const gemma={id:'ollama:gemma',name:'Gemma'}

async function fixture(t,overrides={}){
  const dir=mkdtempSync(join(tmpdir(),'Kepos with spaces '))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const launcher=join(dir,'start.command')
  writeFileSync(launcher,'#!/bin/zsh\nexec llama-server -m '+file+' --lora Repair-LoRA.gguf')
  for(const name of [file,'Qwen-00002-of-00002.gguf','Repair-LoRA.gguf'])writeFileSync(join(dir,name),'GGUF')
  const calls=[]
  const models=library(dir,launcher,{
    portBusy:async()=>false,
    launch:(command,args,options)=>{
      const child=Object.assign(new EventEmitter(),{
        stderr:new EventEmitter(),exitCode:null,killed:false,
        kill(){this.killed=true;this.emit('exit')}
      })
      calls.push({command,args,options,child})
      return child
    },
    probe:async path=>path==='/health'?{status:'ok'}:{data:[{id:file}]},
    ...overrides
  })
  const {models:[{id}]}=await models.settings([dir])
  t.after(models.stop)
  return {models,calls,launcher,id}
}

test('split Qwen uses the configured LoRA launcher without a terminal, only once',async t=>{
  const {models,calls,launcher,id}=await fixture(t)
  const menu=await models.options([gemma])
  assert.deepEqual(menu,[gemma,{id:'gguf:'+id,load:id,name:'GGUF · Qwen + LoRA'}])
  assert.equal(calls.length,0)
  await assert.rejects(models.start(launcher),/model/)
  const ready=await models.start(id)
  assert.deepEqual(ready,{...llamaDescriptor(file),file:id})
  assert.deepEqual(await models.options([llamaDescriptor(file),gemma]),[ready,gemma])
  assert.equal(calls[0].command,'/bin/zsh')
  assert.deepEqual(calls[0].args,['-f',launcher])
  assert.equal(calls[0].options.stdio[0],'ignore')
  await assert.rejects(models.start(id),/occupied/)
  models.stop()
  assert.equal(calls[0].child.killed,true)
})

test('a different server, timeout or busy port never reports a successful switch',async t=>{
  const wrong=await fixture(t,{probe:async()=>({status:'ok',data:[{id:'Other.gguf'}]})})
  await assert.rejects(wrong.models.start(wrong.id),/mismatch/)
  assert.equal(wrong.calls[0].child.killed,true)
  const hung=await fixture(t,{probe:async()=>null,timeout:30})
  await assert.rejects(hung.models.start(hung.id),/timeout/)
  assert.equal(hung.calls[0].child.killed,true)
  const busy=await fixture(t,{portBusy:async()=>true})
  await assert.rejects(busy.models.start(busy.id),/occupied/)
  assert.equal(busy.calls.length,0)
})

test('desktop runtime refuses a second resident model and returns the verified identity after release',async t=>{
  const {models,calls,launcher,id}=await fixture(t)
  const rows=[gemma]
  const runtime=modelRuntime({models,launcher,desktop:true,discover:async()=>[gemma],
    memory:{snapshot:async()=>({rows})}})
  const load=(data)=>runtime.foreground('/load',data,new AbortController().signal)
  assert.equal((await load({id})).status,412)
  assert.equal(calls.length,0)
  rows.length=0
  assert.equal((await load({})).status,400)
  const {status,body}=await load({id})
  assert.equal(status,200)
  assert.deepEqual(body.model,{...llamaDescriptor(file),file:id})
  assert.equal(calls.length,1)
  runtime.stop()
})

test('a stale llama.cpp selection fails before any prompt leaves Kepos',async t=>{
  const paths=[]
  t.mock.method(globalThis,'fetch',async url=>{
    paths.push(new URL(url).pathname)
    return Response.json({data:[{id:'Other.gguf'}]})
  })
  await assert.rejects(streamChat(llamaDescriptor(file).id,[],new AbortController().signal,()=>{}),/model_changed/)
  assert.deepEqual(paths,['/v1/models'])
})
