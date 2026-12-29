// A separate listener for a single invitation. It receives a model, not the
// owner's chat store, filesystem routes, launcher, session or HTTP handler.
import {createServer} from 'node:http'
import {randomBytes} from 'node:crypto'
import {networkInterfaces} from 'node:os'
import {isIPv4} from 'node:net'
import {json,readBody,stream} from './kepos/http.mjs'
import {webAssets} from './kepos/assets.mjs'
import {execFile} from 'node:child_process'
import {replySettings} from './kepos/prompt.mjs'
import {available,defaultChatTokens} from './local.mjs'

const token=()=>randomBytes(24).toString('base64url')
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

export async function inviteGuest({model,generate,memory,ownerBusy,withModel,models=available,network=localNetwork(),
                                   lifetime=30*60000,qr=qrCode}){
  if(!network)throw Error('Подключите Mac к домашней сети Wi-Fi или Ethernet.')
  const state=await memory.snapshot()
  const readyModels=await models()
  if(model==='llama')model=readyModels.find(m=>m.id.startsWith('llama:'))?.id??model
  const ollama=model?.startsWith('ollama:')
  const chosen=state.rows.find(row=>row.id==='llama')
  const llama=model==='llama'||model?.startsWith('llama:')
  if((!ollama&&!(llama&&chosen))||!readyModels.some(m=>m.id===model))
    throw Error('Выберите доступную локальную модель.')
  const name=ollama?model.slice(7):'llama.cpp'
  const ceiling=defaultChatTokens(model)
  const label=ollama?'Ollama · '+name:name
  const ready=state=>ollama?
    state.ollama==='online'&&(state.rows.some(r=>r.id===model)||(!state.rows.length&&state.processes&&state.llama==='offline')):
    state.rows.some(r=>r.id==='llama'&&r.key===chosen.key)
  if(!ready(state))throw Error('Проверьте «Память». Выберите загруженную модель или выгрузите лишнюю.')

  let invitation=token(),session='',peer='',busy=false,closed=false,origin,expires,timer,code=''
  const turns=[],cancel=new AbortController()
  const assets=webAssets('guest')
  const server=createServer({headersTimeout:10000,requestTimeout:15000,maxHeaderSize:8192},async(req,res)=>{
    const send=(status,body)=>json(res,status,body)
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    const ip=req.socket.remoteAddress
    if(closed||Date.now()>=expires||!onNetwork(ip,network)||'http://'+req.headers.host!==origin)return send(403)
    if(req.method==='GET'&&assets(req.url,res))return
    if(req.method!=='POST'||req.headers.origin!==origin)return send(403)
    const key=req.headers['x-guest']
    if(req.url==='/join'&&invitation&&key===invitation){
      // Atomically swap the link for a tab-only credential on first use.
      invitation=code=''
      peer=ip
      session=token()
      return send(200,{session,label,expires,ceiling})
    }
    if(!session||key!==session||ip!==peer)return send(403)
    if(req.url==='/state')return send(200,{label,expires,turns,ceiling})
    if(req.url!=='/send'&&req.url!=='/clear')return send(403)
    if(busy||ownerBusy())return send(409)
    if(req.url==='/clear'){turns.length=0;return send(200)}
    try{
      const data=await readBody(req,16000)
      if(typeof data?.question!=='string'||!data.question.trim()||data.question.length>4000||
         Object.keys(data).some(key=>key!=='question'&&key!=='replyLength'))return send(400)
      const question=data.question.trim()
      const {system,maxTokens}=replySettings(question,data.replyLength)
      if(busy||ownerBusy())return send(409)
      if(closed||res.destroyed||Date.now()>=expires)return send(403)
      busy=true
      const abort=new AbortController()
      res.once('close',()=>abort.abort())
      const signal=AbortSignal.any([cancel.signal,abort.signal,AbortSignal.timeout(180000)])
      async function respond(signal){
        if(!ready(await memory.snapshot()))return send(503)
        if(signal.aborted)return
        const messages=[{role:'system',content:system}]
        for(const t of turns)messages.push({role:'user',content:t.question},{role:'assistant',content:t.answer})
        messages.push({role:'user',content:question})
        const emit=stream(res)
        let answer=''
        const generation=await generate(model,messages,signal,text=>{
          if(signal.aborted||answer.length+text.length>64000)throw Error('stopped')
          answer+=text
          emit({text})
        },Math.min(maxTokens??ceiling,ceiling))
        if(!answer.trim()||signal.aborted)throw Error('stopped')
        if(generation?.finishReason==='length'){
          const notice='\n\n[Достигнут лимит ответа]'
          if(answer.length+notice.length<=64000){answer+=notice;emit({text:notice})}
        }
        turns.push({question,answer})
        if(turns.length>12)turns.shift()
        emit({id:'guest'})
        res.end()
      }
      try{
        if(withModel)return await withModel(signal,()=>send(409),respond)
        return await respond(signal)
      }finally{busy=false}
    }catch(error){
      if(res.destroyed||res.writableEnded)return
      if(!res.headersSent)return send(error instanceof RangeError&&error.message==='body'?413:400)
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
