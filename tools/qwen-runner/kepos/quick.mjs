// Temporary, email-protected Quick Tunnel. The connector handles the OTP and
// consumes its own session cookie. Kepos separately requires owner pairing.
import {get} from 'node:https'
import {resolve4} from 'node:dns'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as delay} from 'node:timers/promises'
import {cloudflared} from './cloudflare.mjs'
import {pairing} from './remote.mjs'

const duration=2*60*60*1000
const address=/https:\/\/([a-z0-9][a-z0-9-]{0,61}[a-z0-9])\.trycloudflare\.com(?=\s|$)/
export function quickAccess(email){
  if(typeof email!=='string'||email.length>254||!/^[a-z0-9][a-z0-9._+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email))
    throw Error('Укажите один адрес владельца в KEPOS_EMAIL. Группы и маски запрещены.')
  return {...pairing(),email,origin:null,provider:'cloudflare',accepts(req){
    return !!this.origin&&req.socket.remoteAddress==='127.0.0.1'&&
      req.headers['x-forwarded-proto']==='https'&&'https://'+req.headers.host===this.origin
  }}
}

// Probe the real public URL without credentials while the local gate is still
// closed. A plain Quick Tunnel, even one that serves a working UI, must fail.
// A newly assigned hostname can stay negative in macOS getaddrinfo. Use the
// configured DNS servers directly. TLS still verifies the original hostname.
function probe(url){
  return new Promise((resolve,reject)=>{
    get(url,{agent:false,family:4,signal:AbortSignal.timeout(6000),
      lookup:(host,_options,done)=>resolve4(host,(error,ips)=>done(error,ips?.[0],4))
    },res=>{
      res.resume()
      resolve({status:res.statusCode,location:res.headers.location})
    }).on('error',reject)
  })
}

export async function checkQuick(origin,request=probe){
  const res=await request(origin+'/')
  if(res.status!==302||!res.location)return false
  const to=new URL(res.location)
  return to.origin==='https://login.trycloudflare.com'&&to.pathname==='/authorize'
}

export function quickStartup(){
  let url,otp=false,protectedMode=false
  return line=>{
    if(line.includes('Your protected quick Tunnel has been created'))protectedMode=true
    if(line.includes('Authentication: One-Time PIN'))otp=true
    const match=line.match(address)
    if(match&&match[1]!=='login')url=match[0]
    return otp&&protectedMode?url:undefined
  }
}

export async function runQuick(app,access,{launch=spawn,check=checkQuick,log=console.log,binary=cloudflared()}={}){
  const dir=mkdtempSync(join(tmpdir(),'kepos-quick-'))
  const end=Date.now()+duration
  let child,timer,deadline
  const stop=()=>{
    access.origin=null
    if(child&&child.exitCode===null&&!child.signalCode)child.kill('SIGTERM')
    rmSync(dir,{recursive:true,force:true})
  }
  process.once('exit',stop)
  try{
    app.server.listen(0,'127.0.0.1')
    await once(app.server,'listening')
    const local='http://127.0.0.1:'+app.server.address().port
    // Isolate from any existing named tunnel configuration on this computer.
    child=launch(binary,['tunnel','--no-autoupdate','--url',local,'--allowed-mail',access.email],
      {env:{HOME:dir,PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','pipe']})
    const done=once(child,'exit').then(()=>null)
    const startup=quickStartup()
    const ready=new Promise(resolve=>{
      for(const input of [child.stderr,child.stdout]){
        createInterface({input}).on('line',line=>{
          const url=startup(line)
          if(url)resolve(url)
        })
      }
      deadline=setTimeout(()=>resolve(null),35000)
    })
    const origin=await Promise.race([ready,done])
    clearTimeout(deadline)
    if(!origin)throw Error('Cloudflare не подтвердил режим One-Time PIN. Проверьте сеть и обновите cloudflared.')
    let verified=false
    for(let i=0;i<30&&child.exitCode===null&&!child.signalCode;i++){
      if(await check(origin).catch(()=>false)){verified=true;break}
      await delay(1200)
    }
    if(!verified||child.exitCode!==null||child.signalCode)
      throw Error('Вход по почте не подтверждён. Доступ к Kepos остался закрыт.')
    access.origin=origin
    const expires=new Date(end).toLocaleTimeString('ru-RU')
    log('Kepos · защищённый вход до '+expires+' по времени Mac. Для остановки нажмите Ctrl+C.')
    log('Адрес для Android и браузера: '+origin+'/')
    log('Сначала подтвердите почту. Затем введите код Kepos: '+access.code.match(/.{4}/g).join(' '))
    log('Код открывает личные беседы и управление моделями. Не передавайте его другим.')
    const expired=new Promise(resolve=>{timer=setTimeout(()=>resolve(true),Math.max(0,end-Date.now()))})
    if(!await Promise.race([done,expired])&&child.signalCode!=='SIGINT')
      throw Error('Соединение с Cloudflare завершилось. Для нового адреса перезапустите make kepos-quick.')
  }finally{
    clearTimeout(timer)
    clearTimeout(deadline)
    process.removeListener('exit',stop)
    stop()
    app.stop()
    app.server.close()
    app.server.closeAllConnections()
  }
}
