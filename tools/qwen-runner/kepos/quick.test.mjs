import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {createServer} from 'node:http'
import {PassThrough} from 'node:stream'
import {checkQuick,quickAccess,quickStartup,runQuick} from './quick.mjs'

const email='owner@example.invalid'
const origin='https://sample-access-name.trycloudflare.com'
const protectedLine='Your protected quick Tunnel has been created! Visit it at'
const otpLine='Authentication: One-Time PIN (using Cloudflare Access)'

test('Quick Tunnel requires exactly one email and a verified HTTPS loopback proxy',()=>{
  for(const input of [undefined,'','*@domain.org',email+',other@example.org',email+' ','--url','user@*.*'])
    assert.throws(()=>quickAccess(input))
  const access=quickAccess(email)
  const headers={host:new URL(origin).host,'x-forwarded-proto':'https'}
  const accepts=(patch={},remoteAddress='127.0.0.1')=>access.accepts({socket:{remoteAddress},headers:{...headers,...patch}})
  assert.equal(accepts(),false)
  access.origin=origin
  assert.equal(accepts(),true)
  assert.equal(accepts({host:'some-other.trycloudflare.com'}),false)
  assert.equal(accepts({'x-forwarded-proto':'http'}),false)
  assert.equal(accepts({},'192.168.1.1'),false)
  assert.equal(access.pair(''),403)
  assert.equal(access.pair(access.code),200)
})

test('plain startup or a URL alone never enables the public site',()=>{
  const read=quickStartup()
  assert.equal(read('Your quick Tunnel has been created!'),undefined)
  assert.equal(read('|  '+origin+'   |'),undefined)
  assert.equal(read(otpLine),undefined)
  assert.equal(read(protectedLine),origin)
  for(const url of ['https://login.trycloudflare.com',origin+'.example.org','http://foo.trycloudflare.com',origin+'/extra']){
    const parse=quickStartup()
    parse(protectedLine)
    parse(otpLine)
    assert.equal(parse(url),undefined)
  }
})

test('an anonymous request must be redirected to the exact OTP broker',async()=>{
  const broker='https://login.trycloudflare.com/authorize'
  const verify=(status,location)=>checkQuick(origin,async url=>{
    assert.equal(url,origin+'/')
    return {status,location}
  })
  assert.equal(await verify(302,broker+'?state=fixture'),true)
  assert.equal(await verify(200,broker),false)
  assert.equal(await verify(302,broker+'/other'),false)
  assert.equal(await verify(302,'https://different.trycloudflare.com/authorize'),false)
  assert.equal(await verify(302,undefined),false)
})

test('launcher requires allowed-mail, keeps gate closed through the probe and revokes it on exit',async()=>{
  const access=quickAccess(email)
  const server=createServer()
  let stopped=false,opened=false,probed=false
  const launch=(_,args,options)=>{
    assert.deepEqual(args,['tunnel','--no-autoupdate','--url','http://127.0.0.1:'+server.address().port,'--allowed-mail',email])
    assert.equal(options.env.TUNNEL_TOKEN,undefined)
    const child=Object.assign(new EventEmitter(),{exitCode:null,signalCode:null,stdout:new PassThrough(),stderr:new PassThrough()})
    child.stderr.end([protectedLine,origin,otpLine,''].join('\n'))
    setImmediate(()=>{child.exitCode=1;child.emit('exit',1,null)})
    return child
  }
  const check=async url=>{
    assert.equal(url,origin)
    assert.equal(access.origin,null)
    probed=true
    return true
  }
  const log=line=>{if(line.includes(origin))opened=access.origin===origin}
  await assert.rejects(runQuick({server,stop(){stopped=true}},access,{binary:'fixture',launch,check,log}),/Cloudflare/)
  assert.equal(opened&&probed&&stopped,true)
  assert.equal(access.origin,null)
  assert.equal(server.listening,false)
})
