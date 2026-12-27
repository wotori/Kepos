import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync,writeFileSync,unlinkSync,symlinkSync,utimesSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {history} from '../history.mjs'
import {conversationFiles} from './storage.mjs'

function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'kepos-storage-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const a=history(dir),b=history(dir),files=conversationFiles(dir)
  const create=question=>a.begin({model:'llama',question}).finish('private body')
  return {a,b,files,create,dir}
}
test('sidebar reuses only unchanged summaries across two sessions',t=>{
  const {a,b,files,create}=setup(t)
  const {id,turn}=create('Первый вопрос')
  create('Второй вопрос')
  const calls=[]
  const scan=()=>files.list(chat=>{calls.push(chat.id);return chat.id})
  scan();scan()
  assert.equal(calls.length,2)
  const initial=a.list()
  assert.ok(!JSON.stringify(initial).includes('private body'))
  assert.throws(()=>{initial[0].label='mutation'})
  b.edit('/rename',{id,title:'Title 1'})
  assert.equal(a.list().find(c=>c.id===id).label,'Title 1')
  scan()
  b.edit('/rename',{id,title:'Title 2'})
  scan()
  assert.deepEqual(calls.slice(2),[id,id])
  assert.equal(a.list().find(c=>c.id===id).label,'Title 2')
  b.edit('/branch',{id,at:turn,quote:'private',start:0,side:'answer',title:'Topic'})
  assert.equal(a.list().find(c=>c.id===id).branches.length,1)
  b.edit('/delete',{id,confirm:true})
  assert.ok(!scan().includes(id))
  assert.equal(a.list().length,1)
  assert.throws(()=>a.edit('/read',{id}))
})

test('deleted, invalid and linked files are excluded even after the index warmed up',t=>{
  const {a,create,dir}=setup(t)
  const {id}=create('Old title')
  const other=create('Keep this')
  const file=join(dir,id+'.json'),source=readFileSync(file)
  assert.equal(a.list().length,2)
  writeFileSync(file,'{')
  assert.equal(a.list().length,1)
  writeFileSync(file,source)
  assert.equal(a.list().length,2)
  unlinkSync(file)
  symlinkSync(join(dir,other.id+'.json'),file)
  assert.deepEqual(a.list().map(row=>row.id),[other.id])
  assert.throws(()=>a.edit('/read',{id}))
})

test('deep branch views keep only the repeated path to the selected anchors',t=>{
  const {a,create}=setup(t)
  let {id,turn}=create('Start'),branch='root'
  for(let i=0;i<25;i++){
    a.begin({id,branch,model:'llama',question:'discard'}).finish('other fork')
    branch=a.edit('/branch',{id,branch,at:turn,side:'answer',quote:'a',start:0,title:'Layer '+i}).branch
    turn=a.begin({id,branch,model:'llama',question:'keep '+i}).finish('a').turn
  }
  const view=a.edit('/read',{id,branch})
  assert.equal(view.turns.length,26)
  assert.ok(view.turns.every(t=>t.question!=='discard'))
})

test('garden dates survive edits and legacy dates are marked without rewriting files on read',t=>{
  const {a,b,create,dir}=setup(t)
  const start=Date.now()
  const {id}=create('First')
  const [{createdAt,estimatedDate}]=b.list()
  assert.ok(createdAt>=start&&createdAt<=Date.now())
  assert.equal(estimatedDate,undefined)
  a.begin({id,model:'llama',question:'More'}).finish('Second')
  assert.equal(b.list()[0].createdAt,createdAt)
  const file=join(dir,id+'.json')
  const chat=JSON.parse(readFileSync(file))
  delete chat.createdAt
  const raw=JSON.stringify(chat)
  writeFileSync(file,raw)
  utimesSync(file,1600000000,1600000000)
  assert.equal(b.list()[0].createdAt,1600000000000)
  assert.equal(b.list()[0].estimatedDate,true)
  assert.equal(readFileSync(file,'utf8'),raw)
  a.edit('/rename',{id,title:'New name'})
  assert.equal(b.list()[0].createdAt,1600000000000)
  assert.equal(b.list()[0].estimatedDate,true)
  const exported=a.exportTree(id)
  assert.doesNotMatch(JSON.stringify(exported),/createdAt|estimatedDate/)
  const imported=a.importTree(exported)
  assert.ok(b.list().find(c=>c.id===imported.id).createdAt>=start)
})
