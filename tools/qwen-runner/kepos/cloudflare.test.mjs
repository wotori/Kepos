import test from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync,sign} from 'node:crypto'
import {EventEmitter,once} from 'node:events'
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {createServer,request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {conversationServer} from '../talk.mjs'
import {publicConfig,cloudflareAccess,accessKeys,runCloudflare,checkAccess} from './cloudflare.mjs'
import {setup} from './cloudflare-setup.mjs'

const settings={host:'kepos.example.org',team:'example',aud:'a'.repeat(64),
  email:'owner@example.org',tunnel:'10000000-1000-1000-1000-100000000000'}
const config=publicConfig(settings)
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048})
const certs={keys:[{...publicKey.export({format:'jwk'}),kid:'current',alg:'RS256'}]}
const time=1700000000
function assertion(fields={},header={}){
  const payload={type:'app',email:config.email,iat:time-2,exp:time+5,sub:'one',
    aud:[config.aud],iss:config.issuer,...fields}
  const base=[{alg:'RS256',kid:'current',...header},payload]
    .map(x=>Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
  return base+'.'+sign('RSA-SHA256',Buffer.from(base),privateKey).toString('base64url')
}
const headers={host:config.host,'x-forwarded-proto':'https','cf-access-jwt-assertion':assertion()}
const keys=async kid=>kid==='current'?publicKey:undefined
const access=()=>cloudflareAccess(config,keys,()=>time*1000)

test('Cloudflare accepts only a dedicated hostname, team, owner and tunnel UUID',()=>{
  for(const patch of [{host:'localhost'},{host:'example.org'},{host:'a.trycloudflare.com'},
    {host:'https://kepos.example.org'},{team:'foo.invalid/path'},{email:'*@example.org'},
    {aud:'wrong'},{tunnel:'../dir'}])assert.throws(()=>publicConfig({...settings,...patch}))
})

test('setup requires confirmation before login, tunnel or DNS changes and never overwrites records',async()=>{
  const answers=[settings.host,settings.team,settings.email,settings.aud,'']
  const actions=[]
  function wizard(input){
    return setup({ask:async()=>input.shift(),run:args=>actions.push(args),
      save:d=>actions.push(d),hasCert:false,log:()=>{}})
  }
  await assert.rejects(wizard([...answers,'no']))
  assert.deepEqual(actions,[])
  await wizard([...answers,'yes',settings.tunnel])
  assert.deepEqual(actions,[['login'],['create','kepos'],settings,['route','dns',settings.tunnel,settings.host]])
})

test('preflight rejects an open hostname, unrelated redirects and teams with unavailable keys',async()=>{
  const login=Response.redirect(config.issuer+'/cdn-cgi/access/login/'+config.host)
  for(const page of [new Response('open'),Response.redirect('https://elsewhere.invalid/'),login])
    await assert.rejects(checkAccess(config,async url=>url===config.origin+'/'?page:Response.json({keys:[]})))
  await checkAccess(config,async(url,options)=>{
    if(url===config.origin+'/'){
      assert.equal(options.redirect,'manual')
      return login
    }
    assert.equal(options.redirect,'error')
    assert.equal(url,config.issuer+'/cdn-cgi/access/certs')
    return Response.json(certs)
  })
})

test('Cloudflare key requests are coalesced, rotated and expire closed',async()=>{
  let calls=0,clock=0
  const get=accessKeys(config.issuer,async()=>{
    calls++
    if(calls>2)throw Error('offline')
    return Response.json({keys:[{...certs.keys[0],kid:calls===1?'current':'new'}]})
  },()=>clock)
  const list=await Promise.all([get('current'),get('current')])
  assert.equal(list[0].asymmetricKeyType,'rsa')
  assert.equal(await get('new'),undefined)
  assert.equal(calls,1)
  clock=31000
  assert.ok(await get('new'))
  assert.equal(await get('current'),undefined)
  clock+=301000
  await assert.rejects(get('new'))
  assert.equal(await get('new'),undefined)
})

test('signed app token requires exact owner, expiry, issuer, audience and loopback HTTPS forwarding',async()=>{
  const gate=access()
  const accepts=(patch={},remoteAddress='127.0.0.1')=>gate.accepts({socket:{remoteAddress},headers:{...headers,...patch}})
  assert.equal(await accepts(),true)
  assert.equal(await accepts({},'192.168.1.1'),false)
  for(const extra of [{host:'other.invalid'},{'x-forwarded-proto':'http'},
    {'cf-access-jwt-assertion':undefined,'cf-access-authenticated-user-email':settings.email}])
    assert.equal(await accepts(extra),false)
  for(const patch of [{iss:'wrong'},{email:'other@example.org'},{aud:['other']},{sub:''},{type:'org'},
    {exp:time},{nbf:time+1},{iat:undefined},{email:undefined}]){
    assert.equal(await accepts({'cf-access-jwt-assertion':assertion(patch)}),false)
  }
  for(const token of ['broken',assertion()+'.',assertion({}, {kid:'other'}),assertion({}, {alg:'none'}),
    assertion().split('.').slice(0,2).join('.')+'.invalid']){
    assert.equal(await accepts({'cf-access-jwt-assertion':token}),false)
  }
})

test('all pages, pairing and conversations require a current assertion even after successful pairing',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-public-'))
  const gate=access()
  const app=conversationServer(dir,async()=>{},'',{},undefined,async()=>[],gate,dir,true,process.env.KEPOS_TEST_RUST==='1')
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  t.after(()=>{app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  function call(path,extra={},body){
    return new Promise((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port:app.server.address().port,path,
        method:body?'POST':'GET',headers:{...headers,origin:config.origin,...extra}},res=>{
        let text=''
        res.on('data',data=>{text+=data})
        res.on('end',()=>resolve({status:res.statusCode,text}))
      })
      req.on('error',reject)
      req.end(JSON.stringify(body))
    })
  }
  const invalid={'cf-access-jwt-assertion':'invalid'}
  assert.equal((await call('/',invalid)).status,403)
  const shell=await call('/')
  assert.match(shell.text,/data-cloudflare="true"/)
  assert.ok(!shell.text.includes(gate.code))
  const code={code:gate.code}
  assert.equal((await call('/pair',invalid,code)).status,403)
  assert.equal((await call('/pair',{origin:'http://'+config.host},code)).status,403)
  assert.equal((await call('/sessions',{},{})).status,403)
  const token=JSON.parse((await call('/pair',{},code)).text).token
  const session={'x-session':token}
  assert.equal((await call('/sessions',session,{})).status,200)
  assert.equal((await call('/sessions',{...session,...invalid},{})).status,403)
  assert.equal((await call('/guest',session,{})).status,403)
})

test('only named Access-protected loopback ingress, removed with its process',async()=>{
  let path,stopped=false
  const server=createServer()
  function check(_,args){
    path=args[2]
    const rule=JSON.parse(readFileSync(path,'utf8'))
    assert.equal(rule.ingress[0].hostname,config.host)
    assert.equal(rule.ingress[0].service,'http://127.0.0.1:'+server.address().port)
    assert.deepEqual(rule.ingress[0].originRequest.access,{required:true,teamName:config.team,audTag:[config.aud]})
    assert.equal(rule.ingress[1].service,'http_status:404')
  }
  function launch(_,args,opts){
    assert.equal(args.at(-1),config.tunnel)
    assert.equal(opts.env.TUNNEL_TOKEN,undefined)
    const child=new EventEmitter()
    setImmediate(()=>{child.exitCode=0;child.emit('exit',0,null)})
    return child
  }
  await runCloudflare({server,stop(){stopped=true}},access(),{launch,check,log:()=>{}})
  assert.equal(stopped,true)
  assert.equal(server.listening,false)
  assert.equal(existsSync(path),false)
})
