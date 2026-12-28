import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {terminalBridge} from './terminal.mjs'
import {history} from '../history.mjs'

const model='ollama:sample'
const question='Какие бывают интерфейсы?'
function setup(t,generate){
  const dir=mkdtempSync(join(tmpdir(),'kepos-terminal-'))
  const bridge=terminalBridge(dir,{
    generate,discover:async()=>[{id:model,name:'Sample'}],
    memory:{snapshot:async()=>({rows:[{id:model}]})}
  })
  t.after(()=>{bridge.close();rmSync(dir,{recursive:true,force:true})})
  const signal=new AbortController().signal
  const events=[]
  const request=(route,data={})=>bridge.request(route,data,signal,event=>events.push(event))
  return {request,events,dir}
}

test('terminal streams text, resumes SQLite threads and shares projects, notes and areas',async t=>{
  const {request,events,dir}=setup(t,async(id,messages,signal,emit,limit,options)=>{
    assert.equal(id,model)
    assert.equal(limit,256)
    assert.equal(options.thinking,undefined)
    emit('Интерфейс ')
    emit('RS-485')
    return {energy:{seconds:1.5}}
  })
  assert.equal((await request('/catalog')).models[0].id,model)
  await request('/send',{question,model,replyLength:'short'})
  assert.deepEqual(events.slice(0,2),[{text:'Интерфейс '},{text:'RS-485'}])
  const {id,turn:at}=events[2]
  const source={id,at,side:'question',start:0,quote:question}
  const {branch}=await request('/branch',{...source,question:'Как устроен Modbus?'})
  assert.notEqual(branch,'root')
  await request('/send',{id,branch,model,question:'Как устроен Modbus?',replyLength:'short'})
  assert.equal((await request('/read',{id,branch})).turns.length,2)
  assert.equal((await request('/read',{id})).turns.length,1)
  await request('/note',{...source,text:'Пометка',insight:true})
  await request('/directions',{id,value:{areas:['Сигналы'],goals:[]}})
  const {project}=await request('/projects',{action:'create',name:'Стенд'})
  await request('/projects',{action:'move',chat:id,id:project.id})
  assert.equal((await request('/search',{query:'Modbus'})).hits[0].branch,branch)
  assert.equal((await request('/graph',{id})).turns[0].insights,1)
  const db=history(dir)
  try{
    const [chat]=db.sessions().chats
    assert.deepEqual(chat.directions.areas,['Сигналы'])
    assert.equal(chat.project,project.id)
    assert.equal(chat.insights,1)
    assert.equal(db.edit('/read',{id}).turns[0].answer,'Интерфейс RS-485')
  }finally{db.close()}
})

test('terminal refuses tools, destructive routes and unconfirmed model switching',async t=>{
  const {request,events}=setup(t,()=>assert.fail('must not run a model'))
  for(const path of ['/delete','/turn','/files','/release','/jobs','/load','/start'])
    assert.equal((await request(path)).status,403)
  assert.equal((await request('/send',{model,question,agent:{}})).status,403)
  assert.equal((await request('/send',{model:'ollama:other',question})).status,412)
  assert.deepEqual(events,[])
})

test('a failed stream never creates a chat or success receipt',async t=>{
  const {request,events}=setup(t,async(id,messages,signal,emit)=>{
    emit('Начало')
    throw Error('compute')
  })
  await assert.rejects(request('/send',{model,question}),/compute/)
  assert.deepEqual(events,[{text:'Начало'}])
  assert.equal((await request('/sessions')).chats.length,0)
})
