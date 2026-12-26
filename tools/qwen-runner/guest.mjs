// A separate listener for a single invitation. It receives a model, not the
// owner's chat store, filesystem routes, launcher, session or HTTP handler.
import {createServer} from 'node:http'
import {randomBytes} from 'node:crypto'
import {networkInterfaces} from 'node:os'
import {isIPv4} from 'node:net'
import {readFileSync} from 'node:fs'
import {execFile} from 'node:child_process'
import {prompt} from './kepos/prompt.mjs'
import {available} from './local.mjs'

const token=()=>randomBytes(24).toString('base64url')
const files=new Map(['guest.html','guest.js','talk.css','guest.css','kepos.svg','markdown.js','math.js'].map(name=>
  [name==='guest.html'?'/':'/'+name,readFileSync(new URL('./'+name,import.meta.url))]))
const types={js:'text/javascript',css:'text/css',svg:'image/svg+xml'}
const privateIP=/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/
export function localNetwork(interfaces=networkInterfaces()){
  // Only physical Mac LAN interfaces. Never listen on a wildcard, VPN or public IP.
  return Object.entries(interfaces).filter(([name])=>/^en\d+$/.test(name))
    .flatMap(([,rows])=>rows).find(r=>!r.internal&&isIPv4(r.address)&&privateIP.test(r.address)&&isIPv4(r.netmask))
}
export function onNetwork(peer,{address,netmask}){
  if(!isIPv4(peer))return false
  const local=address.split('.'),mask=netmask.split('.')
  return peer.split('.').every((v,i)=>(v&mask[i])===(local[i]&mask[i]))
}

// Use macOS Core Image offline. Keep the invitation out of command-line arguments.
function qrCode(url){
  if(process.platform!=='darwin')return ''
  return new Promise(resolve=>{
    const child=execFile('/usr/bin/osascript',['-l','JavaScript','-e',`
      ObjC.import('CoreImage')
      ObjC.import('AppKit')
      const code=$.CIFilter.filterWithName('CIQRCodeGenerator')
      code.setValueForKey($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile,'inputMessage')
      const image=$.NSBitmapImageRep.alloc.initWithCIImage(code.outputImage)
      const png=image.representationUsingTypeProperties($.NSBitmapImageFileTypePNG,$.NSDictionary.dictionary)
      ObjC.unwrap(png.base64EncodedStringWithOptions(0))`],
      {timeout:3500},(err,out)=>resolve(err?'':out.trim()))
    child.stdin.on('error',()=>{})
    child.stdin.end(url)
  })
}

export async function inviteGuest({model,generate,memory,ownerBusy,models=available,network=localNetwork(),
                                   lifetime=30*60000,qr=qrCode}){
  if(!network)throw Error('Подключите Mac к домашней сети Wi-Fi или Ethernet.')
  const state=await memory.snapshot()
  const chosen=state.rows.find(row=>row.id===model)
  const ollama=model?.startsWith('ollama:')
  if((!ollama&&!(model==='llama'&&chosen))||!(await models()).some(m=>m.id===model))
    throw Error('Выберите доступную локальную модель.')
  const name=ollama?model.slice(7):'llama.cpp'
  const label=ollama?'Ollama · '+name:name
  const ready=state=>ollama?
    state.ollama==='online'&&(state.rows.some(r=>r.id===model)||(!state.rows.length&&state.processes&&state.llama==='offline')):
    state.rows.some(r=>r.id==='llama'&&r.key===chosen.key)
  if(!ready(state))throw Error('Проверьте «Память». Выберите загруженную модель или выгрузите лишнюю.')

  let invitation=token(),session='',peer='',busy=false,closed=false,origin,expires,timer,code=''
  const turns=[],cancel=new AbortController()
  const server=createServer({headersTimeout:10000,requestTimeout:15000,maxHeaderSize:8192},async(req,res)=>{
    const send=(status,body={})=>{
      res.writeHead(status,{'Content-Type':'application/json'})
      res.end(JSON.stringify(body))
    }
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    const ip=req.socket.remoteAddress
    if(closed||Date.now()>=expires||!onNetwork(ip,network)||'http://'+req.headers.host!==origin)return send(403)
    if(req.method==='GET'&&files.has(req.url)){
      const type=req.url==='/'?'text/html':types[req.url.split('.').pop()]
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'})
      return res.end(files.get(req.url))
    }
    if(req.method!=='POST'||req.headers.origin!==origin)return send(403)
    const key=req.headers['x-guest']
    if(req.url==='/join'&&invitation&&key===invitation){
      // Atomically swap the link for a tab-only credential on first use.
      invitation=code=''
      peer=ip
      session=token()
      return send(200,{session,label,expires})
    }
    if(!session||key!==session||ip!==peer)return send(403)
    if(req.url==='/state')return send(200,{label,expires,turns})
    if(req.url!=='/send'&&req.url!=='/clear')return send(403)
    if(busy||ownerBusy())return send(409)
    if(req.url==='/clear'){turns.length=0;return send(200)}
    let raw=''
    try{
      req.setEncoding('utf8')
      for await(const chunk of req){
        raw+=chunk
        if(raw.length>16000)return send(413)
      }
      const data=JSON.parse(raw)
      if(typeof data?.question!=='string'||!data.question.trim()||data.question.length>4000||
         Object.keys(data).length!==1)return send(400)
      if(busy||ownerBusy())return send(409)
      if(closed||res.destroyed||Date.now()>=expires)return send(403)
      busy=true
      const abort=new AbortController()
      res.once('close',()=>abort.abort())
      const signal=AbortSignal.any([cancel.signal,abort.signal,AbortSignal.timeout(180000)])
      try{
        if(!ready(await memory.snapshot()))return send(503)
        if(signal.aborted)return
        const question=data.question.trim()
        const messages=[{role:'system',content:prompt(question)}]
        for(const t of turns)messages.push({role:'user',content:t.question},{role:'assistant',content:t.answer})
        messages.push({role:'user',content:question})
        res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8'})
        res.flushHeaders()
        let answer=''
        const emit=event=>res.write(JSON.stringify(event)+'\n')
        await generate(model,messages,signal,text=>{
          if(signal.aborted||answer.length+text.length>64000)throw Error('stopped')
          answer+=text
          emit({text})
        })
        if(!answer.trim()||signal.aborted)throw Error('stopped')
        turns.push({question,answer})
        if(turns.length>12)turns.shift()
        emit({id:'guest'})
        res.end()
      }finally{busy=false}
    }catch{
      if(res.destroyed)return
      if(!res.headersSent)return send(400)
      res.end(JSON.stringify({error:'Модель не смогла завершить ответ.'})+'\n')
    }
  })
  server.maxConnections=16
  await new Promise((resolve,reject)=>{
    server.once('error',reject)
    server.listen(0,network.address,resolve)
  }).catch(()=>{throw Error('Не удалось открыть адрес в локальной сети.')})
  origin='http://'+network.address+':'+server.address().port
  expires=Date.now()+lifetime
  function close(){
    if(closed)return
    closed=true
    clearTimeout(timer)
    cancel.abort()
    server.close()
    server.closeAllConnections()
    turns.length=0
    invitation=session=code=''
  }
  timer=setTimeout(close,lifetime).unref()
  const url=()=>origin+'/#'+invitation
  try{code=await qr(url())}catch{ /* The link works without a QR image. */ }
  return {close,model,get busy(){return busy},get active(){return !closed},
    status:()=>closed?{}:{expires,label,used:!!session,...(invitation?{url:url(),code}:{})}}
}
