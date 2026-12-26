// Separate loopback UI for conversation only. No agent, browser or file tools.
import {createServer} from 'node:http'
import {randomBytes,randomUUID} from 'node:crypto'
import {homedir} from 'node:os'
import {join,isAbsolute} from 'node:path'
import {lstatSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import {library} from './library.mjs'
import {available,streamChat} from './local.mjs'

const system='Отвечай на языке пользователя. Ты собеседник в DevOS без доступа к инструментам. Объясняй математику понятно, по шагам. Пиши формулы в LaTeX: \\( ... \\) внутри текста, \\[ ... \\] на отдельной строке. Не рисуй формулы символами или рамками. Для графика явной функции одной переменной добавь блок кода с языком plot и единственной строкой выражения, например ```plot\nsin(x)+x^2/5\n```. Допустимы x, pi, e, числа, + - * / ^, скобки, sin, cos, tan, ln, exp, sqrt и abs. Не создавай plot для уравнений поля.'
const valid=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id)
const math=readFileSync(new URL('./math.js',import.meta.url))
// Optional local installation. No CDN requests or automatic downloads.
function mathRenderer() {
  const candidates=['/Applications/ChatGPT Classic.app/Contents/Frameworks/ChatGPT.framework/Versions/A/Resources/OAIMarkdown_OAIMarkdown.bundle/katex/katex.min.js',
    '/opt/homebrew/lib/node_modules/katex/dist/katex.min.js','/usr/local/lib/node_modules/katex/dist/katex.min.js']
  for(const path of candidates) {
    try {return readFileSync(path)} catch {}
  }
  return ''
}
const katex=mathRenderer()
const page=readFileSync(new URL('./talk.html',import.meta.url))

export function conversationServer(dir,generate=streamChat,launcher='') {
  const canLaunch=()=>isAbsolute(launcher)&&lstatSync(launcher,{throwIfNoEntry:false})?.isFile()
  let opened=0
  mkdirSync(dir,{mode:0o700,recursive:true})
  if(!lstatSync(dir).isDirectory()) throw Error('invalid storage')
  const models=library(dir)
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
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    if('http://'+req.headers.host!==address()) return send(403,{})
    if(req.method==='GET'&&['/math.js','/katex.js'].includes(req.url)) {
      res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'})
      return res.end(req.url==='/math.js'?math:katex)
    }
    if(req.method==='GET'&&(req.url==='/'||req.url==='/?view=math')) {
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
      const {id,model,question,roots}=JSON.parse(raw)
      if(req.url==='/settings') return send(200,await models.settings(roots))
      if(req.url==='/unload'&&!busy) {models.stop();return send(200,{})}
      if(req.url==='/load'&&!busy) {
        try {await models.start(id);return send(202,{})}
        catch(e) {return send(200,{error:e.message==='occupied'?'Порт 8080 занят. Остановите текущий сервер перед загрузкой другого GGUF.':'Проверьте файл и установку llama-server.'})}
      }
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
      const error=e.message==='context'?'Сократите вопрос или начните новую беседу.':
        e.message==='compute'?'Ошибка вычисления. Перезапустите локальный сервер модели.':
          'Модель не ответила. Проверьте сервер и доступность модели.'
      res.end(JSON.stringify({error})+'\n')
    }
  })
  server.once('close',models.stop)
  return {server,stop:models.stop,url:()=>address()+'/#'+token,idle:()=>!busy&&Date.now()-last>3600000}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const base=join(homedir(),'Library/Application Support/QwenRunner')
  const app=conversationServer(join(base,'conversations'),streamChat,
    process.env.QWEN_START_COMMAND||join(base,'start.command'))
  process.once('exit',app.stop)
  const startURL=()=>process.argv.includes('--math')?app.url().replace('/#','/?view=math#'):app.url()
  const open=()=>spawn('/usr/bin/open',[startURL()],{stdio:'ignore'})
  for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.once(sig,()=>process.exit(0))
  app.server.listen(0,'127.0.0.1',()=>{
    console.log('DEV/OS · Открываю беседу в браузере. Оставьте терминал открытым. Для выхода нажмите Ctrl+C.')
    open()
    if(!process.stdin.isTTY) process.stdin.on('data',open)
    setInterval(()=>{if(app.idle()) process.exit(0)},60000).unref()
  })
}
