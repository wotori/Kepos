import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {ekzaServer} from './ekza.mjs'

test('Ekza uses only the injected GPU and peer sessions, without guest or host controls',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ekza-private-'))
  let calls=0
  const resume=Promise.withResolvers()
  const gpu={
    model:'local',check:async()=>{},loaded:async()=>null,
    async generate(messages,{onText,signal,maxTokens,threads,think}){
      calls++
      assert.equal(think,calls===3)
      assert.equal(messages.at(-1).content,'hello')
      if(!think){
        assert.equal(maxTokens,64)
        assert.ok(threads>0&&threads<=2)
      }
      signal.throwIfAborted()
      onText('первый ')
      await resume.promise
      onText('world')
      return {tokens:3}
    }
  }
  const access={
    origin:'http://home.example.ts.net:8787',restricted:true,
    accepts:async req=>req.headers.peer==='owner',
    pair:code=>code==='test'?{status:200,token:'paired'}:{status:403},
    authenticated:req=>req.headers['x-session']==='paired'
  }
  assert.throws(()=>ekzaServer(dir,gpu,null))
  assert.throws(()=>ekzaServer(dir,gpu,access,{rust:true}),/context/i)
  const app=ekzaServer(dir,{...gpu,contextSize:8192},access,{rust:process.env.KEPOS_TEST_RUST==='1'})
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  t.after(()=>{app.stop();app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const base='http://127.0.0.1:'+app.server.address().port
  const post=(route,data={},headers={})=>fetch(base+route,{method:'POST',
    headers:{origin:access.origin,peer:'owner','x-session':'paired',...headers},body:JSON.stringify(data),signal:AbortSignal.timeout(5000)})
  assert.equal((await post('/pair',{code:'test'},{peer:'other'})).status,403)
  assert.equal((await post('/pair',{code:'test'},{origin:'http://other'})).status,403)
  assert.deepEqual(await (await post('/pair',{code:'test'})).json(),{token:'paired'})
  assert.equal((await post('/sessions',{}, {'x-session':'invalid'})).status,403)
  for(const path of ['/guest','/settings','/release','/load','/start','/files'])assert.equal((await post(path)).status,403)
  const {models}=await (await post('/catalog')).json()
  assert.deepEqual(models.map(m=>m.id),['ollama:local'])
  const request={power:'eco',model:models[0].id,turns:[],question:'hello'}
  assert.equal((await post('/send',{...request,file:{name:'a.py',version:null}})).status,403)
  await (await post('/temporary',{...request,model:'ollama:unknown'})).text()
  assert.equal(calls,0)
  // Hold generation open until a remote client actually receives the first fragment.
  const response=await post('/send',request)
  assert.equal(response.headers.get('x-accel-buffering'),'no')
  assert.match(response.headers.get('cache-control'),/no-transform/)
  const body=response.body.pipeThrough(new TextDecoderStream())
  const reader=body.getReader()
  let prefix=''
  try{
    while(!prefix.split('\n').slice(0,-1).some(line=>JSON.parse(line).text)){
      const {value,done}=await reader.read()
      assert.equal(done,false)
      prefix+=value
    }
    const events=prefix.trim().split('\n').map(line=>JSON.parse(line))
    assert.equal(events.find(event=>event.text).text,'первый ')
    assert.equal(events.find(event=>event.context).context.capacity,8192)
    assert.equal((await (await post('/sessions')).json()).chats.length,0)
  }finally{resume.resolve();reader.releaseLock()}
  let tail=''
  for await(const part of body)tail+=part
  assert.match(tail,/world/)
  assert.match(tail,/"turn":/)
  assert.equal((await (await post('/sessions')).json()).chats.length,1)
  const output=await (await post('/temporary',request)).text()
  assert.match(output,/world/)
  assert.match(output,/"tokens":3/)
  assert.equal((await (await post('/sessions')).json()).chats.length,1)
  assert.equal(calls,2)
  const thinking=await post('/send',{...request,power:'standard',replyThinking:true})
  assert.match(await thinking.text(),/world/)
  assert.equal(calls,3)
})
