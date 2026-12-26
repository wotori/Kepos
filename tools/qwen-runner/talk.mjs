// Separate loopback UI for conversation only. No agent, browser or file tools.
import {createServer} from 'node:http'
import {randomBytes} from 'node:crypto'
import {homedir} from 'node:os'
import {join,isAbsolute} from 'node:path'
import {lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import {library} from './library.mjs'
import {available,streamChat} from './local.mjs'

import {history} from './history.mjs'
import {titleMessages} from './titles.mjs'
import {diagramAssets} from './diagrams.mjs'
import {memoryService,needsConfirmation} from './memory.mjs'
import {inviteGuest} from './guest.mjs'

const types={js:'text/javascript',css:'text/css',svg:'image/svg+xml'}
const assets=new Map(['math.js','talk.js','markdown.js','diagram.js','talk.css','kepos.svg'].map(name=>
  ['/'+name,readFileSync(new URL('./'+name,import.meta.url))]))
// Optional local installation. No CDN requests or automatic downloads.
function mathRenderer() {
  const candidates=['/Applications/ChatGPT Classic.app/Contents/Frameworks/ChatGPT.framework/Versions/A/Resources/OAIMarkdown_OAIMarkdown.bundle/katex/katex.min.js',
    '/opt/homebrew/lib/node_modules/katex/dist/katex.min.js','/usr/local/lib/node_modules/katex/dist/katex.min.js']
  for(const path of candidates) {
    try {return readFileSync(path)} catch {}
  }
  return ''
}
assets.set('/katex.js',mathRenderer())
const page=readFileSync(new URL('./talk.html',import.meta.url),'utf8')

export function conversationServer(dir,generate=streamChat,launcher='',memory=memoryService(),invite=inviteGuest) {
  const canLaunch=()=>isAbsolute(launcher)&&lstatSync(launcher,{throwIfNoEntry:false})?.isFile()
  let opened=0
  mkdirSync(dir,{mode:0o700,recursive:true})
  if(!lstatSync(dir).isDirectory()) throw Error('invalid storage')
  const models=library(dir)
  const token=randomBytes(32).toString('hex')
  const chats=history(dir),diagram=diagramAssets()
  const themeFile=join(dir,'theme')
  function theme(value){
    const choices=['oled','green','graphite','light']
    if(value!==undefined){
      if(!choices.includes(value))throw Error('theme')
      if(lstatSync(themeFile,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('theme')
      writeFileSync(themeFile,value,{mode:0o600})
    }
    try{
      const stat=lstatSync(themeFile,{throwIfNoEntry:false})
      const saved=stat?.isFile()&&stat.size<32?readFileSync(themeFile,'utf8'):''
      if(choices.includes(saved))return saved
    }catch{}
    return 'oled'
  }
  const address=()=> 'http://127.0.0.1:'+server.address().port
  let last=Date.now(),busy=false,guest=null,naming=null,recentTurn=null
  const occupied=()=>busy||!!guest?.busy
  async function share(model){
    if(occupied()||guest?.active||typeof model!=='string')throw Error('Проверьте выбор модели и дождитесь завершения ответа.')
    naming?.abort()
    busy=true
    try{
      guest=await invite({model,generate,memory,ownerBusy:()=>busy})
      if(!server.listening)guest.close()
      return guest.status()
    }finally{busy=false}
  }
  const server=createServer(async(req,res)=>{
    const send=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(body))}
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    if('http://'+req.headers.host!==address()) return send(403,{})
    if(req.method==='GET'&&diagram(req.url,address(),res))return
    if(req.method==='GET'&&assets.has(req.url)) {
      const type=types[req.url.split('.').pop()]
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'})
      return res.end(assets.get(req.url))
    }
    if(req.method==='GET'&&['/','/?view=math','/?view=guest'].includes(req.url)) {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
      // Use the validated preference on the first paint, even while model discovery runs.
      return res.end(page.replace('data-theme="oled"','data-theme="'+theme()+'"'))
    }
    if(req.method!=='POST'||req.headers.origin!==address()||req.headers['x-session']!==token)
      return send(403,{})
    if(!['/memory','/guest'].includes(req.url))last=Date.now()
    try {
      let raw=''
      req.setEncoding('utf8')
      for await(const part of req) {
        raw+=part
        if(raw.length>32000) return send(413,{})
      }
      const data=JSON.parse(raw)
      const {id,model,question,roots}=data
      if(req.url==='/theme')return send(200,{theme:theme(data.theme)})
      if(['/read','/branch','/note','/rename','/delete'].includes(req.url))return send(200,chats.edit(req.url,data))
      if(req.url==='/settings') return send(200,await models.settings(roots))
      if(req.url==='/guest'){
        if(data.action==='status')return send(200,guest?.status()||{})
        last=Date.now()
        if(data.action==='close'){guest?.close();return send(200,{})}
        if(data.action!=='open')return send(400,{})
        try{return send(200,await share(model))}
        catch(error){return send(200,{error:error.message})}
      }
      if(req.url==='/memory')return send(200,{...await memory.snapshot(),busy:occupied()})
      if(req.url==='/list')return send(200,{chats:chats.list(),theme:theme(),models:await available(),canLaunch:!!canLaunch(),guest:!!guest?.active})
      if(req.url==='/title'){
        // Only the just-answered turn may request a title. Never load a model
        // for an old conversation, and give the next foreground request priority.
        if(!recentTurn||data.turn!==recentTurn||occupied()||guest?.active)return send(200,{})
        recentTurn=null
        const cancel=new AbortController()
        naming=cancel
        res.once('close',()=>cancel.abort())
        const signal=AbortSignal.any([cancel.signal,AbortSignal.timeout(12000)])
        try{
          const job=chats.titleRequest(data)
          if(!job||!(await memory.snapshot()).rows.some(r=>r.id===job.model)||signal.aborted)return send(200,{})
          let raw=''
          await generate(job.model,titleMessages(job),signal,chunk=>{
            raw+=chunk
            if(raw.length>200)cancel.abort()
          },32)
          if(!res.destroyed)send(200,signal.aborted?{}:{title:job.apply(raw)})
        }catch{if(!res.destroyed)send(200,{})}
        finally{if(naming===cancel)naming=null}
        return
      }
      if(!['/release','/load','/start','/send'].includes(req.url))return send(400,{})
      if(occupied())return send(409,{})
      naming?.abort()
      recentTurn=null
      busy=true
      try{
        if(req.url==='/release'){
          if(data.confirm!==true||typeof data.key!=='string'||typeof id!=='string')return send(400,{})
          try{
            await memory.release(data)
            if(guest?.model===id)guest.close()
            if(id==='llama')opened=0
            return send(200,{})
          }catch(error){return send(200,{error:error.message})}
        }
        const load=req.url==='/load'||req.url==='/start'
        const switching=load||typeof model==='string'&&model.startsWith('ollama:')
        if(switching&&data.allowMultiple!==true&&needsConfirmation(await memory.snapshot(),load?'llama':model))
          return send(412,{})

        if(req.url==='/load') {
          try {await models.start(id);return send(202,{})}
          catch(e) {return send(200,{error:e.message==='occupied'?'Порт 8080 занят. Остановите текущий сервер перед загрузкой другого GGUF.':'Проверьте файл и установку llama-server.'})}
        }
        if(req.url==='/start'&&canLaunch()&&Date.now()-opened>120000) {
          if((await available()).some(m=>m.id==='llama')) return send(200,{})
          opened=Date.now()
          spawn('/usr/bin/open',[launcher],{stdio:'ignore'})
          return send(202,{})
        }
        if(req.url!=='/send'||typeof question!=='string'||!question.trim()||question.length>8000||
           typeof model!=='string'||model.length>170) return send(400,{})
        if(res.destroyed)return
        const {messages,finish}=chats.begin(data)
        const cancel=new AbortController()
        res.once('close',()=>cancel.abort())
        const signal=AbortSignal.any([cancel.signal,AbortSignal.timeout(300000)])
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
        const saved=finish(answer)
        recentTurn=saved.turn
        emit(saved)
        res.end()
      } finally {busy=false}
    } catch(e) {
      if(res.destroyed) return
      if(!res.headersSent) return send(e.message==='context'?422:400,{})
      const error=['ENOENT','branch','stale'].includes(e.code||e.message)?'Беседа была изменена или удалена. Обновите историю.':
        e.message==='context'?'Сократите вопрос или начните новую беседу.':
        e.message==='compute'?'Ошибка вычисления. Перезапустите локальный сервер модели.':
          'Модель не ответила. Проверьте сервер и доступность модели.'
      res.end(JSON.stringify({error})+'\n')
    }
  })
  function stop(){naming?.abort();guest?.close();models.stop()}
  server.once('close',stop)
  return {server,stop,share,url:()=>address()+'/#'+token,idle:()=>!occupied()&&Date.now()-last>3600000}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const base=join(homedir(),'Library/Application Support/QwenRunner')
  const app=conversationServer(join(base,'conversations'),streamChat,
    process.env.QWEN_START_COMMAND||join(base,'start.command'))
  process.once('exit',app.stop)
  const guest=process.argv.includes('--guest')
  const view=guest?'guest':process.argv.includes('--math')?'math':''
  const startURL=()=>view?app.url().replace('/#','/?view='+view+'#'):app.url()
  const open=()=>spawn('/usr/bin/open',[startURL()],{stdio:'ignore'})
  for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.once(sig,()=>process.exit(0))
  app.server.listen(0,'127.0.0.1',async()=>{
    if(guest&&process.env.MODEL){
      try{await app.share(process.env.MODEL)}
      catch(error){console.error(error.message)}
    }
    console.log('Kepos · Открываю беседу в браузере. Оставьте терминал открытым. Для выхода нажмите Ctrl+C.')
    open()
    if(!process.stdin.isTTY) process.stdin.on('data',open)
    setInterval(()=>{if(app.idle()) process.exit(0)},60000).unref()
  })
}
