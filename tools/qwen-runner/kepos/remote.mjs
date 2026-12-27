// Personal mode only. Tailscale Serve owns the network listener and the
// browser must still pair with the random code displayed on the host.
import {execFileSync,spawn} from 'node:child_process'
import {randomInt,timingSafeEqual} from 'node:crypto'
import {existsSync} from 'node:fs'
import {once} from 'node:events'

const port=8787
const binary=()=>['/Applications/Tailscale.app/Contents/MacOS/Tailscale','/usr/local/bin/tailscale','/opt/homebrew/bin/tailscale'].find(existsSync)||'tailscale'

export function remoteConfig(status,existing){
  if(status.BackendState!=='Running'||!status.Self?.Online)
    throw Error('Подключите этот Mac к Tailscale и повторите make kepos-remote.')
  const node=status.Self
  const login=status.User?.[node.UserID]?.LoginName
  if(!login||node.Tags?.length||!Number.isSafeInteger(node.UserID)||!node.UserID)
    throw Error('Нужна личная учётная запись Tailscale на устройстве без тегов.')
  const name=node.DNSName?.replace(/\.$/,'')
  if(!name||!/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i.test(name)||!status.CurrentTailnet?.MagicDNSEnabled)
    throw Error('Для адреса Kepos включите MagicDNS в Tailscale.')
  if(existing?.TCP?.[port]||Object.values(existing?.Foreground||{}).some(item=>item.TCP?.[port]))
    throw Error('Порт 8787 уже используется в Tailscale Serve. Проверьте tailscale serve status.')
  const scheme=status.CertDomains?.includes(name)?'https':'http'
  return {login,scheme,host:name+':'+port,origin:scheme+'://'+name+':'+port}
}

export function pairing(now=Date.now){
  const code=Array.from({length:3},()=>String(randomInt(10000)).padStart(4,'0')).join('')
  let failures=0,retryAt=0
  return {
    code,
    pair(value){
      const time=now()
      if(time<retryAt)return 429
      if(typeof value==='string'&&/^\d{12}$/.test(value)&&timingSafeEqual(Buffer.from(value),Buffer.from(code))){
        failures=0
        return 200
      }
      if(++failures>=5){retryAt=time+60000;failures=0}
      return 403
    }
  }
}

export function personalAccess(config,now=Date.now){
  return {
    ...config,...pairing(now),
    accepts(req){
      const h=req.headers
      // Serve can omit X-Forwarded-Proto for plain HTTP. In that case
      // require the original Host as well as the forwarded authority.
      const proto=h['x-forwarded-proto']
      const protocolMatches=proto===config.scheme||
        (config.scheme==='http'&&proto===undefined&&h.host===config.host)
      return req.socket.remoteAddress==='127.0.0.1'&&
        h['tailscale-funnel-request']===undefined&&h['tailscale-user-login']===config.login&&
        h['x-forwarded-host']===config.host&&protocolMatches
    },
  }
}

export function readRemoteConfig(){
  const read=(...args)=>JSON.parse(execFileSync(binary(),[...args,'--json'],{
    encoding:'utf8',timeout:8000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','ignore']
  }))
  let status,existing
  try{
    status=read('status')
    existing=read('serve','status')
  }catch{throw Error('Не удалось прочитать состояние Tailscale. Проверьте tailscale status.')}
  return remoteConfig(status,existing)
}

// Foreground Serve routes are released with the child process. Never clear,
// reset, or replace a user's persistent configuration.
export async function runRemote(app,access,{launch=spawn,log=console.log}={}){
  const server=app.server
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const target='http://127.0.0.1:'+server.address().port
  const child=launch(binary(),['serve','--'+access.scheme+'='+port,target],{stdio:['ignore','inherit','inherit']})
  const cleanup=()=>{if(child.exitCode===null&&!child.signalCode)child.kill('SIGTERM')}
  process.once('exit',cleanup)
  try{
    await once(child,'spawn')
    log('\nKepos · личный сервер. Дождитесь подтверждения Tailscale Serve.')
    log('На другом устройстве своей учётной записи откройте '+access.origin+'/')
    log('Код входа до остановки сервера: '+access.code.match(/.{4}/g).join(' '))
    log('Код даёт доступ ко всем беседам и управлению моделями. Не передавайте его другим.')
    log('Оставьте Mac на питании с открытой крышкой. Для остановки нажмите Ctrl+C.\n')
    const [code,signal]=await once(child,'exit')
    if(code!==0&&signal!=='SIGINT')throw Error('Tailscale Serve завершился. Проверьте настройки Tailscale.')
  }finally{
    cleanup()
    process.removeListener('exit',cleanup)
    app.stop()
    server.close()
    server.closeAllConnections()
  }
}
