import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {history} from './site-fixture.mjs'
import {ideaLimit,ideaTokens,parseIdeas} from './ideas.mjs'

const answer='🔌 Линия RS-485 передаёт разность напряжений. Помогает витая пара.'
const idea={text:'Дифференциальная передача',quote:'разность напряжений'}
const cited={...idea,start:answer.indexOf(idea.quote)}

test('idea anchors are exact, bounded, deduplicated and ordered by the source',()=>{
  const items=[{text:'Кабель',quote:'витая пара'},{...idea,start:44},idea,
    {text:'Выдумка',quote:'Bluetooth'},{text:'Линия',quote:'RS-485'}, {text:'Четвёртая',quote:'Линия'}]
  const found=parseIdeas('```json\n'+JSON.stringify(items)+'\n```',answer)
  assert.deepEqual(found.map(i=>i.quote),['RS-485',idea.quote,'витая пара'])
  assert.deepEqual(found[1],cited)
  for(const row of found)assert.equal(answer.slice(row.start,row.start+row.quote.length),row.quote)
  for(const bad of ['[','{}','[{"quote":"fake","text":"unverified"}]',' '.repeat(ideaLimit+1)+'[]'])
    assert.throws(()=>parseIdeas(bad,answer))
  assert.deepEqual(parseIdeas('[]',answer),[])
})

function store(t){
  const dir=mkdtempSync(join(tmpdir(),'kepos-ideas-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const chats=history(dir)
  const saved=chats.begin({model:'llama',question:'Private question'}).finish(answer)
  return {dir,chats,...saved}
}

test('extraction keeps concurrent notes, reuses results and never revives deleted chats',t=>{
  const {chats,id,turn}=store(t)
  const first=chats.ideaRequest({id,turn}),second=chats.ideaRequest({id,turn})
  assert.throws(()=>first.apply('incomplete'))
  chats.edit('/note',{id,at:turn,side:'answer',quote:'RS-485',start:answer.indexOf('RS-485'),text:'Private note'})
  first.apply('[]')
  assert.deepEqual(second.apply(JSON.stringify([idea])),{ideas:[]})
  assert.equal(chats.edit('/read',{id}).notes[0].text,'Private note')
  const next=chats.begin({id,model:'llama',question:'more'}).finish('x'.repeat(9000))
  const task=chats.ideaRequest(next)
  assert.equal(task.messages[1].content.length,8000)
  chats.edit('/delete',{id,confirm:true})
  assert.throws(()=>task.apply('[]'))
  assert.equal(chats.list().length,0)
})

test('private markers survive a new reader, allow recoloring and stay out of exports and compact graphs',t=>{
  const {dir,chats,id,turn}=store(t)
  const anchor={id,at:turn,side:'answer',quote:'RS-485',start:answer.indexOf('RS-485')}
  const [thought]=chats.edit('/note',{...anchor,text:anchor.quote,marker:'mint'}).notes
  chats.edit('/note',{...anchor,text:anchor.quote})
  assert.throws(()=>chats.edit('/note',{...anchor,text:'bad',marker:'toString'}))
  chats.edit('/note',{...anchor,text:thought.text,note:thought.id,marker:'rose'})
  chats.close()
  const reopened=history(dir)
  t.after(()=>reopened.close())
  assert.deepEqual(reopened.graph(id,true).turns[0].ideas.map(i=>i.marker),['rose','note'])
  assert.doesNotMatch(JSON.stringify(reopened.graph(id)),/marker|rose/)
  assert.doesNotMatch(JSON.stringify(reopened.exportTree(id)),/marker|rose/)
})

test('a thought can lose just the underline and retain its colour, replies and edited text',t=>{
  const {dir,chats,id,turn}=store(t)
  const anchor={id,at:turn,side:'answer',quote:'RS-485',start:answer.indexOf('RS-485')}
  const [thought]=chats.edit('/note',{...anchor,text:'Моя мысль',marker:'violet'}).notes
  const note=thought.id
  const reply=chats.edit('/note',{...anchor,text:'Комментарий',parent:note}).notes[1]
  assert.throws(()=>chats.edit('/note',{id,note,underline:'no'}))
  assert.throws(()=>chats.edit('/note',{id,note:reply.id,underline:false}))
  assert.throws(()=>chats.edit('/note',{id,note:'missing',underline:false}))
  chats.edit('/note',{id,note,underline:false})
  chats.close()
  const reopened=history(dir)
  t.after(()=>reopened.close())
  const {notes}=reopened.edit('/read',{id})
  assert.deepEqual(notes,[{...thought,underline:false},reply])
  assert.doesNotMatch(JSON.stringify(reopened.exportTree(id)),/underline|violet|Моя мысль/)
  const restored=reopened.edit('/note',{id,note,underline:true})
  assert.deepEqual(restored.notes,[thought,reply])
})

test('insights survive reopen and remain separate from colors, prompts, compact graphs and exports',t=>{
  const {chats,id,turn,dir}=store(t)
  const anchor={id,at:turn,side:'answer',quote:'RS-485',start:answer.indexOf('RS-485')}
  const start=Date.now()
  const [item]=chats.edit('/note',{...anchor,text:'Private discovery',marker:'red',insight:true,insightAt:1}).notes
  const note=item.id
  assert.ok(item.insightAt>=start)
  chats.edit('/note',{id,note,underline:false})
  chats.edit('/note',{...anchor,note,text:item.text,marker:'blue'})
  chats.close()
  const db=history(dir)
  t.after(()=>db.close())
  assert.deepEqual(db.edit('/note',{id,note,insight:true}).notes,[{...item,marker:'blue',underline:false}])
  assert.equal(db.sessions().chats[0].insights,1)
  assert.doesNotMatch(JSON.stringify(db.sessions()),/Private discovery|insightAt/)
  assert.equal(db.graph(id,true).turns[0].ideas[0].insight,true)
  for(const value of [db.graph(id),db.exportTree(id),db.exportTree(id,{layout:'lines',structure:'original'}),
    db.begin({id,model:'llama',question:'Продолжим'}).messages]){
    assert.doesNotMatch(JSON.stringify(value),/Private discovery|insight/i)
  }
  for(const bad of [0,1,'true',null,{}])assert.throws(()=>db.edit('/note',{id,note,insight:bad}))
  const unstarred=db.edit('/note',{id,note,insight:false}).notes[0]
  assert.equal(unstarred.insight,undefined)
  assert.equal(unstarred.insightAt,undefined)
  assert.equal(unstarred.marker,'blue')
  assert.equal(unstarred.text,item.text)
  assert.equal(unstarred.underline,false)
  assert.equal(db.list()[0].insights,undefined)
})

test('a starred reply belongs to the turn that owns its quote, deletion never removes a conversation',t=>{
  const {chats,id,turn}=store(t)
  t.after(()=>chats.close())
  const anchor={id,at:turn,side:'answer',quote:'RS-485',start:answer.indexOf('RS-485')}
  const {branch}=chats.edit('/branch',{...anchor,title:'Transmission'})
  const child=chats.begin({id,branch,model:'llama',question:'Как?'}).finish('Ответ')
  const place={...anchor,branch,at:child.turn,quote:'Ответ',start:0}
  const [parent]=chats.edit('/note',{...place,text:'comment'}).notes
  const reply=chats.edit('/note',{...place,parent:parent.id,text:'moment',insight:true}).notes[1]
  chats.edit('/note',{...anchor,branch,text:'trunk',insight:true})
  const summary=chats.list()[0]
  assert.equal(summary.insights,2)
  assert.equal(summary.branches[0].insights,1)
  const step=chats.graph(id,true).turns[1]
  assert.equal(step.insights,1)
  assert.equal(step.ideas.find(n=>n.insight).noteId,reply.id)
  assert.throws(()=>chats.edit('/note',{id,note:reply.id,insight:false}))
  for(const bad of ['',false,null,'unknown'])assert.throws(()=>chats.edit('/delete',{id,branch,note:bad,confirm:true}))
  const result=chats.edit('/delete',{id,branch,note:parent.id,confirm:true})
  assert.equal(result.notes.length,1)
  assert.equal(result.turns.length,2)
  assert.equal(chats.list()[0].insights,1)
  assert.equal(chats.list()[0].branches[0].insights,undefined)
  assert.equal(chats.graph(id,true).turns[1].ideas.length,0)
})
