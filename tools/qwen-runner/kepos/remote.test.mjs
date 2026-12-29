import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once, EventEmitter } from 'node:events'
import { remoteConfig, personalAccess, runRemote } from './remote.mjs'
import { conversationServer } from '../talk.mjs'

const status={
  BackendState:'Running',
  Self:{Online:true,UserID:42,DNSName:'home.example.ts.net.'},
  CurrentTailnet:{MagicDNSEnabled:true},
  User:{42:{LoginName:'owner@example.invalid'}},
  CertDomains:['home.example.ts.net']
}
test('personal mode requires an online untagged owner and an unused Serve port',()=>{
  assert.equal(remoteConfig(status,{}).origin,'https://home.example.ts.net:8787')
  assert.equal(remoteConfig({...status,CertDomains:null},{}).origin,'http://home.example.ts.net:8787')
  for(const patch of [{BackendState:'Stopped'},{Self:{...status.Self,Online:false}},{User:null},
    {Self:{...status.Self,Tags:['tag:shared']}},{CurrentTailnet:null},{Self:{...status.Self,DNSName:'other.invalid'}}])
    assert.throws(()=>remoteConfig({...status,...patch},{}))
  const conflict={TCP:{8787:{HTTPS:true}}}
  for(const config of [conflict,{Foreground:{a:conflict}}])assert.throws(()=>remoteConfig(status,config),/8787/)
})

test('HTTP Serve may omit the protocol only with matching authorities and owner',()=>{
  const access=personalAccess(remoteConfig({...status,CertDomains:null},{}))
  const headers={host:access.host,'x-forwarded-host':access.host,'tailscale-user-login':access.login}
  const accepted=(override={},remoteAddress='127.0.0.1')=>access.accepts({socket:{remoteAddress},headers:{...headers,...override}})
  assert.equal(accepted(),true)
  assert.equal(accepted({},'192.168.1.2'),false)
  for(const override of [{host:'other'},{'x-forwarded-host':undefined},{'x-forwarded-proto':'https'},
    {'x-forwarded-proto':''},{'tailscale-user-login':'other'},{'tailscale-funnel-request':'?1'}])
    assert.equal(accepted(override),false)
  const https=personalAccess(remoteConfig(status,{}))
  assert.equal(https.accepts({socket:{remoteAddress:'127.0.0.1'},headers}),false)
})

test('pairing has a cooldown and forwarded identities require a loopback proxy',()=>{
  let clock=0
  const access=personalAccess(remoteConfig(status,{}),()=>clock)
  assert.equal(access.accepts({socket:{remoteAddress:'192.168.1.2'},headers:{
    'tailscale-user-login':access.login,'x-forwarded-host':access.host,'x-forwarded-proto':access.scheme}}),false)
  for(let i=0;i<5;i++)assert.equal(access.pair('no'),403)
  assert.equal(access.pair(access.code),429)
  clock=60001
  assert.equal(access.pair(access.code),200)
})

test('only the paired owner can access remote chats. No guest invites or public proxy',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-personal-'))
  const access=personalAccess(remoteConfig(status,{}))
  const rows=[]
  const app=conversationServer(dir,async(_model,_messages,_signal,emit)=>emit('remote reply'),
    '',{snapshot:async()=>({rows})},()=>assert.fail('guest listener'),async()=>[],access,dir,true,process.env.KEPOS_TEST_RUST==='1')
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  t.after(()=>{app.stop();app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  assert.equal(app.url(),access.origin+'/')
  const base='http://127.0.0.1:'+app.server.address().port
  const proxy={'X-Forwarded-Host':access.host,'X-Forwarded-Proto':access.scheme,'Tailscale-User-Login':access.login}
  const post=(path,body={},headers={})=>fetch(base+path,{method:'POST',
    headers:{...proxy,origin:access.origin,...headers},body:JSON.stringify(body)})
  assert.equal((await fetch(base)).status,403)
  const page=await (await fetch(base,{headers:proxy})).text()
  assert.match(page,/data-remote="true"/)
  assert.ok(!page.includes(access.code))
  const auth={code:access.code}
  for(const headers of [{origin:'https://different.invalid'},{'X-Forwarded-Host':'different.invalid'},
    {'X-Forwarded-Proto':'http'},{'Tailscale-User-Login':'other@example.invalid'},{'Tailscale-Funnel-Request':'?1'}])
    assert.equal((await post('/pair',auth,headers)).status,403)
  assert.equal((await post('/sessions')).status,403)
  const {token}=await (await post('/pair',auth)).json()
  assert.match(token,/^[a-f0-9]{64}$/)
  assert.ok(!page.includes(token))
  const session={'X-Session':token}
  assert.equal((await post('/session',{},session)).status,200)
  assert.equal((await post('/guest',{action:'open'},session)).status,403)
  assert.equal((await post('/sessions',{},{...session,'Tailscale-User-Login':'other'})).status,403)
  assert.equal((await post('/sessions',{},{...session,origin:base})).status,403)
  const request={question:'temporary',model:'llama',turns:[]}
  assert.equal((await post('/temporary',request)).status,403)
  assert.equal((await post('/temporary',{...request,turns:[{role:'system',content:'bad'}]},session)).status,400)
  rows.push({id:'ollama:ready'})
  assert.equal((await post('/temporary',{...request,model:'ollama:other'},session)).status,412)
  const temp=await (await post('/temporary',{...request,model:'ollama:ready'},session)).text()
  rows.pop()
  assert.match(temp,/remote reply/)
  assert.deepEqual((await (await post('/sessions',{},session)).json()).chats,[])
  const fileTask={question:'Создай скрипт demo.py',model:'llama'}
  for(const path of ['/jobs','/file-set'])
    assert.equal((await post(path,{action:'list'},session)).status,403)
  assert.equal((await post('/turn',{...fileTask,selection:{mode:'agent'}},session)).status,403)
  for(const route of ['/list','/catalog']){
    const catalog=await (await post(route,{},session)).json()
    assert.equal(catalog.turnProtocol,undefined)
    assert.equal(catalog.agentAvailable,undefined)
  }
  for(const route of ['/send','/temporary']){
    assert.equal((await post(route,{...fileTask,selection:{mode:'agent'}},session)).status,403)
    const forged={...fileTask,turns:[],activeFile:{name:'demo.py',version:'x'}}
    assert.equal((await post(route,forged,session)).status,403)
  }
  const lines=await (await post('/send',fileTask,session)).text()
  assert.doesNotMatch(lines,/stage|activeFile/)
  assert.match(lines,/remote reply/)
  const {chats}=await (await post('/sessions',{},session)).json()
  assert.equal(chats.length,1)
  const view=await (await post('/read',{id:chats[0].id},session)).json()
  assert.equal(view.turns[0].answer,'remote reply')
  const turn={model:'llama',question:'Q',answer:'A',id:view.turns[0].id,branch:'bad',energy:{
    mode:'standard',seconds:3,samples:4,tokens:10,private:'skip'
  }}
  const keep={action:'saveTemporary',id:view.id,turns:[turn]}
  assert.equal((await post('/tree/import',keep)).status,403)
  assert.equal((await post('/tree/import',{...keep,turns:[turn,{...turn,answer:42}]},session)).status,400)
  assert.equal((await (await post('/sessions',{},session)).json()).chats.length,1)
  const target=await (await post('/tree/import',keep,session)).json()
  assert.notEqual(target.id,view.id)
  const copy=await (await post('/read',target,session)).json()
  assert.notEqual(copy.turns[0].id,turn.id)
  assert.equal(copy.turns[0].branch,'root')
  assert.deepEqual(copy.turns[0].energy,{mode:'standard',seconds:3,samples:4,tokens:10})
})

test('foreground Serve receives only a loopback target and its exit closes Kepos',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-serve-'))
  const access=personalAccess(remoteConfig(status,{}))
  const app=conversationServer(dir,async()=>{},'',{},undefined,async()=>[],access,dir,true,process.env.KEPOS_TEST_RUST==='1')
  t.after(()=>{app.server.close();app.stop();rmSync(dir,{recursive:true,force:true})})
  let args
  function launch(_,argv){
    args=argv
    const child=new EventEmitter()
    child.exitCode=null
    child.kill=()=>assert.fail('already exited')
    queueMicrotask(()=>child.emit('spawn'))
    setImmediate(()=>{child.exitCode=0;child.emit('exit',0,null)})
    return child
  }
  await runRemote(app,access,{launch,log:()=>{}})
  assert.deepEqual(args.slice(0,-1),['serve','--https=8787'])
  assert.match(args.at(-1),/^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(app.server.listening,false)
})
