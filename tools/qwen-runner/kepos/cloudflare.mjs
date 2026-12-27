// Named, locally managed tunnels only. Cloudflare Access is checked both in
// cloudflared and on every HTTP request here, before serving even the app shell.
import {createPublicKey,verify} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,lstatSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {pairing} from './remote.mjs'

export const home=join(homedir(),'.cloudflared')
export const configPath=join(home,'kepos.json')
const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export function publicConfig(raw,dir=home){
  const read=key=>typeof raw?.[key]==='string'?raw[key].trim():''
  const host=read('host').toLowerCase(),team=read('team').toLowerCase()
  const email=read('email').toLowerCase(),aud=read('aud'),tunnel=read('tunnel')
  const labels=host.split('.')
  if(host.length>253||labels.length<3||!labels.every(part=>label.test(part))||
    !/^[a-z]{2,63}$/.test(labels.at(-1))||host.endsWith('.trycloudflare.com'))
    throw Error('Укажите отдельный поддомен Kepos в host без https://, порта и пути.')
  if(!label.test(team))throw Error('В team укажите имя команды перед .cloudflareaccess.com.')
  if(!/^[a-f0-9]{64}$/.test(aud))throw Error('Нужен Application Audience (AUD) приложения Cloudflare Access.')
  if(!/^[^@\s*,;]+@[^@\s*,;]+\.[^@\s*,;]+$/.test(email))throw Error('В email укажите один адрес владельца.')
  if(!uuid.test(tunnel))throw Error('В tunnel укажите UUID отдельного локального туннеля Kepos.')
  return {host,team,aud,email,tunnel,credentials:join(dir,tunnel+'.json'),
    origin:'https://'+host,issuer:'https://'+team+'.cloudflareaccess.com'}
}

// Only use this team's HTTPS endpoint. Neither JWT headers nor a request Host
// can select a key server. Share in-flight lookups and bound retries on rotation.
export function accessKeys(issuer,request=fetch,now=Date.now){
  let keys=new Map(),expires=0,retry=0,pending
  async function refresh(){
    retry=now()+30000
    const response=await request(issuer+'/cdn-cgi/access/certs',{
      redirect:'error',signal:AbortSignal.timeout(6000),
    })
    if(!response.ok)throw Error('keys')
    const {keys:rows}=await response.json()
    const next=new Map()
    for(const jwk of rows){
      if(jwk.kty!=='RSA'||!jwk.kid||(jwk.alg&&jwk.alg!=='RS256')||(jwk.use&&jwk.use!=='sig'))continue
      next.set(jwk.kid,createPublicKey({key:jwk,format:'jwk'}))
    }
    if(!next.size)throw Error('keys')
    keys=next
    expires=now()+300000
  }
  return async kid=>{
    if(now()<expires&&keys.has(kid))return keys.get(kid)
    if(!pending&&now()>=retry)pending=refresh().finally(()=>{pending=undefined})
    if(pending)await pending
    return now()<expires?keys.get(kid):undefined
  }
}

export function cloudflareAccess(config,keyFor=accessKeys(config.issuer),now=Date.now){
  return {...config,provider:'cloudflare',...pairing(now),async accepts(req){
    const headers=req.headers
    const token=headers['cf-access-jwt-assertion']
    if(req.socket.remoteAddress!=='127.0.0.1'||headers.host!==config.host||
      headers['x-forwarded-proto']!=='https'||typeof token!=='string'||token.length>12000||
      !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token))return false
    try{
      const [head,body,sig]=token.split('.')
      const decode=part=>JSON.parse(Buffer.from(part,'base64url').toString('utf8'))
      const {alg,kid,crit}=decode(head)
      if(alg!=='RS256'||typeof kid!=='string'||!kid||crit!==undefined)return false
      const key=await keyFor(kid)
      if(!key||!verify('RSA-SHA256',Buffer.from(head+'.'+body),key,Buffer.from(sig,'base64url')))return false
      const claims=decode(body),time=Math.floor(now()/1000)
      return claims.iss===config.issuer&&claims.type==='app'&&
        Array.isArray(claims.aud)&&claims.aud.includes(config.aud)&&
        typeof claims.sub==='string'&&claims.sub.length>0&&
        typeof claims.email==='string'&&claims.email.toLowerCase()===config.email&&
        Number.isSafeInteger(claims.exp)&&claims.exp>time&&
        Number.isSafeInteger(claims.iat)&&claims.iat<=time+30&&claims.iat<claims.exp&&
        (claims.nbf===undefined||Number.isSafeInteger(claims.nbf)&&claims.nbf<=time)
    }catch{return false}
  }}
}

export function tunnelConfig(config,port){
  const {tunnel,host,credentials,team,aud}=config
  return {tunnel,'credentials-file':credentials,ingress:[
    {hostname:host,service:'http://127.0.0.1:'+port,originRequest:{
      access:{required:true,teamName:team,audTag:[aud]},
    }},
    {service:'http_status:404'},
  ]}
}

export async function checkAccess(config,request=fetch){
  // No cookies, user data or redirects. Refuse to start behind an open route
  // or an unrelated sign-in page. The signed assertion is still mandatory.
  try{
    const response=await request(config.origin+'/',{redirect:'manual',signal:AbortSignal.timeout(8000)})
    await response.body?.cancel()
    const location=new URL(response.headers.get('location'))
    if(![302,303,307].includes(response.status)||location.origin!==config.issuer||
      !location.pathname.startsWith('/cdn-cgi/access/login/'))throw Error('gate')
  }catch{throw Error('Не найден вход Cloudflare Access на '+config.origin+'. Проверьте DNS, team и защиту всего поддомена. Туннель не запущен.')}
  try{await accessKeys(config.issuer,request)()}catch{throw Error('Недоступны ключи Cloudflare Access. Проверьте team и подключение.')}
}

export function cloudflared(){
  const binary=['/opt/homebrew/bin/cloudflared','/usr/local/bin/cloudflared'].find(existsSync)
  if(!binary)throw Error('Не найден cloudflared. Установите brew install cloudflared. См. tools/qwen-runner/CLOUDFLARE.md')
  return binary
}

export async function prepareCloudflare(){
  const binary=cloudflared()
  let raw
  try{raw=JSON.parse(readFileSync(configPath,'utf8'))}
  catch{throw Error('Запустите make kepos-public-setup или проверьте ~/.cloudflared/kepos.json. См. tools/qwen-runner/CLOUDFLARE.md.')}
  const config=publicConfig(raw)
  try{
    const stat=lstatSync(config.credentials)
    if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0)throw Error('permissions')
    const data=JSON.parse(readFileSync(config.credentials,'utf8'))
    if(data.TunnelID!==config.tunnel||!data.TunnelSecret||!data.AccountTag)throw Error('credentials')
  }catch{throw Error('Проверьте UUID, владельца и права 600 у ~/.cloudflared/<UUID>.json.')}
  await checkAccess(config)
  return {...config,binary}
}

export async function runCloudflare(app,access,{launch=spawn,check=execFileSync,log=console.log}={}){
  const dir=mkdtempSync(join(tmpdir(),'kepos-cloud-'))
  let child
  const stop=()=>{if(child&&child.exitCode===null&&!child.signalCode)child.kill('SIGTERM')}
  const clean=()=>{stop();rmSync(dir,{force:true,recursive:true})}
  process.once('exit',clean)
  try{
    app.server.listen(0,'127.0.0.1')
    await once(app.server,'listening')
    const file=join(dir,'config.yml')
    writeFileSync(file,JSON.stringify(tunnelConfig(access,app.server.address().port)),{mode:0o600})
    const args=['tunnel','--config',file]
    // Keep global TUNNEL_* environment overrides out of this connector.
    const env={HOME:homedir(),PATH:'/usr/bin:/bin'}
    check(access.binary,[...args,'ingress','validate'],{env,timeout:8000,stdio:'ignore'})
    child=launch(access.binary,[...args,'--no-autoupdate','run',access.tunnel],{env,stdio:['ignore','inherit','inherit']})
    const done=once(child,'exit')
    log('Kepos · дождитесь сообщения Registered tunnel connection.')
    log('На телефоне откройте '+access.origin+'/ и войдите в Cloudflare Access.')
    log('Личный код Kepos до остановки сервера: '+access.code.match(/.{4}/g).join(' '))
    log('Код открывает историю и управление моделями. Не передавайте его. Для остановки нажмите Ctrl+C.')
    const [code,signal]=await done
    if(code!==0&&signal!=='SIGINT')throw Error('connector')
  }catch{throw Error('Не удалось запустить или сохранить подключение Cloudflare. Проверьте cloudflared и UUID туннеля.')}
  finally{
    process.removeListener('exit',clean)
    clean()
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href&&process.argv[2]==='--check'){
  try{
    const config=await prepareCloudflare()
    console.log('Проверены файлы, перенаправление Access и ключи команды для '+config.host+'. Туннель не запускался.')
  }catch(error){console.error(error.message);process.exitCode=1}
}
