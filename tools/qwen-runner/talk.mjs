// Separate loopback UI for conversation only. No agent, browser or file tools.
import {createServer} from 'node:http'
import {randomBytes,randomUUID} from 'node:crypto'
import {homedir} from 'node:os'
import {join,isAbsolute} from 'node:path'
import {lstatSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import {available,streamChat} from './local.mjs'

const system='Отвечай на языке пользователя. Ты собеседник в DevOS без доступа к инструментам. Объясняй математику понятно, по шагам. Используй обычный текст и читаемые символы Unicode вместо LaTeX.'
const valid=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id)
const page=readFileSync(new URL('./talk.html',import.meta.url))

export function conversationServer(dir,generate=streamChat,launcher='') {
  const canLaunch=()=>isAbsolute(launcher)&&lstatSync(launcher,{throwIfNoEntry:false})?.isFile()
  let opened=0
  mkdirSync(dir,{mode:0o700,recursive:true})
  if(!lstatSync(dir).isDirectory()) throw Error('invalid storage')
  const token=randomBytes(32).toString('hex')
  const file=id=>join(dir,id+'.json')
  function load(id) {
    if(!valid(id)) throw Error('id')
    const stat=lstatSync(file(id))
    if(!stat.isFile()||stat.size>4*1024*1024) throw Error('invalid')
    return JSON.parse(readFileSync(file(id),'utf8'))
  }
  function list() {
    return readdirSync(dir).filter(n=>n.endsWith('.json')&&valid(n.slice(0,-5)))
      .map(n=>({id:n.slice(0,-5),time:lstatSync(join(dir,n)).mtimeMs}))
      .sort((a,b)=>b.time-a.time).slice(0,100).flatMap(({id})=>{
        try {return [{id,label:load(id).turns[0].question.slice(0,60)}]} catch {return []}
      })
  }
  const address=()=> 'http://127.0.0.1:'+server.address().port
  let last=Date.now(),busy=false
  const server=createServer(async(req,res)=>{
    const send=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(body))}
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    if('http://'+req.headers.host!==address()) return send(403,{})
    if(req.method==='GET'&&req.url==='/') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
      return res.end(page)
    }
    if(req.method!=='POST'||req.headers.origin!==address()||req.headers['x-session']!==token)
      return send(403,{})
    last=Date.now()
    try {
      let raw=''
      req.setEncoding('utf8')
      for await(const part of req) {
        raw+=part
        if(raw.length>32000) return send(413,{})
      }
      const {id,model,question}=JSON.parse(raw)
      if(req.url==='/list') return send(200,{chats:list(),models:await available(),canLaunch:!!canLaunch()})
      if(req.url==='/start'&&canLaunch()&&Date.now()-opened>120000) {
        if((await available()).some(m=>m.id==='llama')) return send(200,{})
        opened=Date.now()
        spawn('/usr/bin/open',[launcher],{stdio:'ignore'})
        return send(202,{})
      }
      if(req.url==='/read') return send(200,load(id))
      if(req.url!=='/send'||typeof question!=='string'||!question.trim()||question.length>8000||
         typeof model!=='string'||model.length>170) return send(400,{})
      const chat=id?load(id):{id:randomUUID(),turns:[]}
      if(busy) return send(409,{})
      if(chat.turns.length>=200) return send(422,{})
      busy=true
      try {
        const cancel=new AbortController()
        res.once('close',()=>cancel.abort())
        const signal=AbortSignal.any([cancel.signal,AbortSignal.timeout(300000)])
        const messages=[{role:'system',content:system}]
        for(const turn of chat.turns.slice(-12))
          messages.push({role:'user',content:turn.question},{role:'assistant',content:turn.answer})
        messages.push({role:'user',content:question})
        res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8'})
        res.flushHeaders()
        const emit=event=>res.write(JSON.stringify(event)+'\n')
        let answer=''
        await generate(model,messages,signal,chunk=>{
          answer+=chunk
          if(answer.length>64000) throw Error('context')
          emit({text:chunk})
        })
        if(!answer.trim()||signal.aborted) throw Error('aborted')
        chat.turns.push({model,question,answer})
        const json=JSON.stringify(chat)
        if(Buffer.byteLength(json)>4*1024*1024) throw Error('context')
        const tmp=join(dir,'.'+randomUUID())
        writeFileSync(tmp,json,{flag:'wx',mode:0o600})
        renameSync(tmp,file(chat.id))
        emit({id:chat.id})
        res.end()
      } finally {busy=false}
    } catch(e) {
      if(res.destroyed) return
      if(!res.headersSent) return send(400,{})
      res.end(JSON.stringify({error:e.message==='context'?'Сократите вопрос или начните новую беседу.':'Модель не ответила. Проверьте сервер и доступность модели.'})+'\n')
    }
  })
  return {server,url:()=>address()+'/#'+token,idle:()=>!busy&&Date.now()-last>3600000}
}

if(import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const base=join(homedir(),'Library/Application Support/QwenRunner')
  const app=conversationServer(join(base,'conversations'),streamChat,
    process.env.QWEN_START_COMMAND||join(base,'start.command'))
  const open=()=>spawn('/usr/bin/open',[app.url()],{stdio:'ignore'})
  app.server.listen(0,'127.0.0.1',()=>{
    open()
    if(!process.stdin.isTTY) process.stdin.on('data',open)
    setInterval(()=>{if(app.idle()) process.exit(0)},60000).unref()
  })
}
