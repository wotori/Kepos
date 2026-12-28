import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {conversationServer} from '../talk.mjs'
import {history} from '../history.mjs'

test('summaries, model discovery and legacy clients have independent authenticated paths',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-catalog-'))
  let probes=0
  const models=[{id:'llama',name:'test'}]
  const discover=async()=>{probes++;return models}
  const app=conversationServer(dir,async()=>assert.fail('no inference'),'',{},undefined,discover)
  const {id}=history(dir).begin({model:'llama',question:'Question'}).finish('Private answer')
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{app.stop();app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const {origin,hash}=new URL(app.url())
  const post=(path,body='{}',token=hash.slice(1))=>fetch(origin+path,{method:'POST',
    headers:{Origin:origin,'X-Session':token},body})
  for(const path of ['/sessions','/directions','/search','/projects','/catalog','/list']){
    assert.equal((await post(path,'{}','wrong')).status,403)
    assert.equal((await post(path,'[]')).status,400)
    assert.equal((await post(path,' '.repeat(33000))).status,413)
  }
  const {chats}=await (await post('/sessions')).json()
  assert.equal(chats[0].id,id)
  assert.deepEqual(Object.keys(chats[0]).sort(),['branches','createdAt','directions','id','label','questions'])
  assert.equal(chats[0].questions,1)
  assert.doesNotMatch(JSON.stringify(chats),/Private answer/)
  const {hits}=await (await post('/search',JSON.stringify({query:'private ans'}))).json()
  assert.equal(hits[0].id,id)
  assert.equal(hits[0].side,'answer')
  assert.equal(probes,0)
  const catalog=await (await post('/catalog')).json()
  assert.deepEqual(catalog,{models,replyThinking:true,canLaunch:false,guest:false,turnProtocol:1,agentAvailable:true,ownerTasks:1})
  assert.equal(probes,1)
  assert.deepEqual(await (await post('/list')).json(),{chats:chats.map(({directions,...row})=>row),theme:'oled',...catalog})
})
