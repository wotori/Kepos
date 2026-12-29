import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {history} from './site-fixture.mjs'

function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'kepos-hierarchy-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const h=history(dir),model='test'
  const {id,turn:first}=h.begin({model,question:'Modbus'}).finish('RTU')
  const ask=(branch,question)=>h.begin({id,branch,question,model}).finish('Answer').turn
  const fork=(branch,at,title)=>h.edit('/branch',{
    id,branch,at,title,side:'answer',quote:'RTU',start:0
  }).branch
  const later=ask('root','Later root question')
  const topic=fork('root',first,'Interfaces')
  const local=ask(topic,'RS-485')
  return {h,dir,id,first,later,topic,local,ask,fork}
}

test('a fork of an inherited turn is filed under its open branch but uses the original context',t=>{
  const {dir,id,first,later,topic,fork,ask}=setup(t)
  const child=fork(topic,first,'Timing')
  const h=history(dir)
  const [a,b]=h.list()[0].branches
  assert.equal(a.parent,'root')
  assert.equal(a.folder,undefined)
  assert.equal(b.folder,topic)
  assert.equal(b.parent,'root')
  assert.equal(h.graph(id).branches.find(r=>r.id===child).at,first)
  const message=h.begin({id,branch:child,model:'test',question:'How long?'})
  assert.equal(message.messages[1].content,'Modbus')
  assert.doesNotMatch(JSON.stringify(message.messages),/Later root question|RS-485/)
  message.finish('Duration')
  const child2=fork(child,first,'Another topic')
  ask(child2,'Another question')
  const view=h.edit('/read',{id,branch:child2})
  assert.equal(view.branches.at(-1).folder,child)
  assert.deepEqual(view.turns.map(t=>t.question),['Modbus','Another question'])
  assert.throws(()=>fork(child2,later,'Outside context'),/anchor/)
  assert.equal(h.edit('/delete',{id,branch:child2,confirm:true}).branch,child)
  assert.equal(h.edit('/delete',{id,branch:child,confirm:true}).branch,topic)
})

test('deleting an organizational subtree removes all descendants and preserves other forks',t=>{
  const {h,id,first,topic,fork,ask}=setup(t)
  const sibling=fork('root',first,'Independent topic')
  const child=fork(topic,first,'Timing')
  const local=ask(child,'Duration')
  const leaf=fork(child,local,'Implementation')
  ask(leaf,'Example')
  h.edit('/note',{id,branch:child,at:local,side:'answer',start:0,quote:'Answer',text:'Nested note'})
  const pending=h.begin({id,branch:leaf,question:'Another example',model:'test'})
  const view=h.edit('/delete',{id,branch:topic,confirm:true})
  assert.equal(view.branch,'root')
  assert.deepEqual(view.branches.map(b=>b.id),[sibling])
  assert.deepEqual(h.graph(id).turns.map(q=>q.question),['Modbus','Later root question'])
  assert.deepEqual(h.edit('/read',{id,branch:sibling}).turns.map(q=>q.id),[first])
  assert.throws(()=>pending.finish('Other example'),/branch/)
})

test('garden summaries retain fork positions without indexing private content',t=>{
  const {h,id,topic,first,ask,fork}=setup(t)
  const second=ask(topic,'Later in fork')
  const sub=fork(topic,second,'Nested')
  fork(topic,first,'Inherited')
  ask(sub,'Private question')
  const [row]=h.list()
  assert.equal(row.questions,5)
  assert.deepEqual(row.branches.map(b=>[b.forkAt,b.questions]),[[1,2],[2,1],[1,0]])
  assert.doesNotMatch(JSON.stringify(row),/Private question|Answer|RTU|Later root question|RS-485/)
  assert.equal(row.branches[2].parent,'root')
  assert.equal(row.branches[2].folder,topic)
  assert.equal(row.id,id)
})
