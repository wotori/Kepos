import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {terminalBridge} from '../../kepos-core/tests/fixtures/previous-terminal.mjs'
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

async function selectedAnswer(t){
  const answer='RS-485\n💡 RS-485'
  const {request,events}=setup(t,async(id,messages,signal,emit)=>emit(answer))
  await request('/send',{question,model})
  const {id,turn:at}=events.at(-1)
  // The second occurrence starts at UTF-16 offset 10, not Python index 9.
  const anchor={at,side:'answer',start:10,quote:'RS-485'}
  assert.equal(answer.lastIndexOf(anchor.quote),anchor.start)
  return {request,id,anchor}
}

test('terminal recolors a selected answer without replacing the comment at the same offset',async t=>{
  const {request,id,anchor}=await selectedAnswer(t)
  const source={id,branch:'root',...anchor}
  const {notes:[thought]}=await request('/note',{...source,marker:'mint',text:anchor.quote,insight:true})
  const comment='Проверить согласование линии'
  await request('/note',{...source,marker:'note',text:comment})
  await request('/note',{...source,note:thought.id,marker:'violet',text:thought.text})

  const {notes,turns}=await request('/read',{id})
  assert.equal(notes.length,2)
  for(const {at,side,start,quote} of notes){
    assert.deepEqual({at,side,start,quote},anchor)
    assert.equal(turns[0][side].slice(start,start+quote.length),quote)
  }
  const updated=notes.find(n=>n.id===thought.id)
  assert.equal(updated.marker,'violet')
  assert.equal(updated.insight,true)
  assert.equal(notes.find(n=>n.marker==='note').text,comment)
  const [turn]=(await request('/graph',{id,withThoughts:true})).turns
  assert.equal(turn.notes,2)
  assert.equal(turn.insights,1)
  assert.equal(turn.ideas.find(n=>n.noteId===thought.id).marker,'violet')
})

test('terminal keeps the open folder for an inherited fork but reads from its actual source',async t=>{
  const {request,id,anchor}=await selectedAnswer(t)
  const first='Как подключить шину?'
  const second='Как выбрать кабель?'
  const {branch}=await request('/branch',{id,...anchor,question:first})
  await request('/send',{id,branch,question:first,model})
  const nested=await request('/branch',{id,branch,...anchor,question:second})
  assert.deepEqual(nested.turns.map(t=>t.id),[anchor.at])
  const [chat]=(await request('/sessions')).chats
  const folder=chat.branches.find(b=>b.id===nested.branch)
  assert.equal(folder.folder,branch)
  assert.equal(folder.parent,'root')
  assert.equal(folder.questions,0)
  assert.equal(folder.forkAt,1)

  await request('/send',{id,branch:nested.branch,question:second,model})
  const view=await request('/read',{id,branch:nested.branch})
  assert.deepEqual(view.turns.map(t=>t.question),[question,second])
  assert.deepEqual((await request('/read',{id,branch})).turns.map(t=>t.question),[question,first])
  assert.equal(view.branches.find(b=>b.id===nested.branch).folder,branch)
  const graph=await request('/graph',{id})
  assert.equal(graph.branches.length,2)
  for(const {at,side,start,quote} of graph.branches)
    assert.deepEqual({at,side,start,quote},anchor)
  assert.equal(graph.turns.find(t=>t.branch===nested.branch).question,second)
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

test('head comparison uses the exact same prompt and isolates both continuations',async t=>{
  const inputs=[]
  const {request,events,dir}=setup(t,async(id,messages,signal,emit,limit,options)=>{
    inputs.push({messages,thinking:!!options.thinking})
    options.thinking?.('transient')
    emit('Answer '+inputs.length)
  })
  await request('/send',{question,model})
  const {id,turn:at}=events.at(-1)
  const prompt='Как устроен Modbus?'
  const source={id,at,side:'answer',start:0,quote:'Answer 1',question:prompt,variant:true}
  const {branch}=await request('/branch',source)
  assert.equal((await request('/catalog')).replyThinking,true)
  await request('/send',{id,branch,question:prompt,model,replyThinking:false})
  await request('/send',{id,question:prompt,model,replyThinking:true})
  assert.deepEqual(inputs[1].messages,inputs[2].messages)
  assert.equal(inputs[1].thinking,false)
  assert.equal(inputs[2].thinking,true)
  assert.ok(!JSON.stringify(events).includes('transient'))
  assert.equal((await request('/read',{id})).turns.at(-1).replyThinking,true)
  assert.equal((await request('/read',{id,branch})).turns.at(-1).replyThinking,false)
  await assert.rejects(request('/branch',source),/stale/)
  const other=await request('/branch',{...source,variant:undefined})
  await request('/send',{id,branch:other.branch,question:prompt,model})
  assert.match(inputs[3].messages.at(-1).content,/Цитата из беседы/)
  const db=history(dir)
  try{
    for(const view of [undefined,{layout:'lines',structure:'original'}]){
      const tree=db.exportTree(id,view)
      assert.equal(tree.branches[0].variant,true)
      const imported=db.importTree(tree)
      const fork=db.edit('/read',imported).branches[0]
      const history=db.begin({...imported,branch:fork.id,model,question:'Дальше'}).messages
      assert.equal(history.at(-3).content,prompt)
      assert.equal(history.at(-2).content,'Answer 2')
    }
  }finally{db.close()}
})

test('terminal thinking only applies to text requests with an adequate budget',async t=>{
  const {request}=setup(t,()=>assert.fail('preflight should reject the request'))
  for(const patch of [{replyThinking:1},{replyThinking:true,replyLength:'short'},{replyThinking:true,power:'eco'}]){
    assert.equal((await request('/send',{model,question,...patch})).status,400)
  }
})
