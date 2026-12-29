// The manual editor and background queue are local-only. A personal Ekza
// launcher can explicitly grant the narrower foreground branch agent.
import {attachmentBodyLimit,attachmentSupport} from './kepos/attachments.mjs'
import {editProfiles} from './kepos/strategy-settings.mjs'
import {localVoice,voiceLimit} from './kepos/voice.mjs'
import {workspace,branchWorkspace} from './kepos/workspace.mjs'
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {randomBytes} from 'node:crypto'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {lstatSync,mkdirSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import {library} from './library.mjs'
import {dataDirectory} from './kepos/desktop.mjs'
import {available,streamChat} from './local.mjs'
import {checkInferenceBinary,localInference} from './kepos/local-inference.mjs'
import {checkCatalogBinary,discoverLocal,scanLocal} from './kepos/local-catalog.mjs'
import {checkMemoryBinary,localMemory} from './kepos/local-memory.mjs'

import {listenForReopen,reopen} from './kepos/reopen.mjs'
import {modelMenu} from './kepos/queue-link.mjs'
import {bindCore} from './kepos/core-transport.mjs'
import {createOwnerCore,leaseProfile} from './kepos/core-slot.mjs'
import {withEditorPack} from './kepos/editor-pack.mjs'
import {libraryAPI,libraryRoute,terminalLibrary} from './kepos/library-api.mjs'
import {checkHistoryBinary,createHistoryReader} from './kepos/core-store.mjs'
import {checkWriterBinary} from './kepos/core-writer.mjs'
import {ownerPort,launchAddress} from './kepos/links.mjs'
import {maxBytes} from './tree/document.mjs'
import {history} from './history.mjs'
import {backgroundJobs} from './kepos/background-jobs.mjs'
import {modelRuntime} from './kepos/runtime.mjs'
import {json,stream,readBody,failure} from './kepos/http.mjs'
import {diagramAssets} from './diagrams.mjs'
import {memoryService} from './memory.mjs'
import {inviteGuest} from './guest.mjs'

import {webAssets} from './kepos/assets.mjs'
import {personalAccess,readRemoteConfig,runRemote} from './kepos/remote.mjs'
import {quickAccess,runQuick} from './kepos/quick.mjs'
import {cloudflareAccess,prepareCloudflare,runCloudflare} from './kepos/cloudflare.mjs'
import {ProjectError} from './kepos/projects.mjs'
import {themePreference} from './kepos/preferences.mjs'

export function conversationServer(dir,generate,launcher='',memory,invite=inviteGuest,discover=available,remote=null,home=homedir(),primary=true,rust=false,ownerCore) {
  mkdirSync(dir,{mode:0o700,recursive:true})
  if(!lstatSync(dir).isDirectory()) throw Error('invalid storage')
  const release=primary&&!remote?leaseProfile(dir,rust):null
  try{
    const app=openServer(dir,generate,launcher,memory,invite,discover,remote,home,primary,rust,ownerCore)
    if(release)app.server.once('close',release)
    return app
  }catch(error){
    release?.()
    throw error
  }
}

function openServer(dir,generate,launcher,memory,invite,discover,remote,home,primary,rust,ownerCore) {
  const token=randomBytes(32).toString('hex')
  // Engine selection is independent of transport privileges. The owner
  // socket, file editor, job scheduler and guest sharing stay local.
  const native=primary===true&&rust===true
  const localCore=native&&!remote
  if(memory===undefined)memory=native?localMemory():memoryService()
  const models=library(dir,launcher,native?{scan:scanLocal}:undefined)
  const desktop=discover===available&&!remote?.restricted
  if(native&&discover===available)discover=discoverLocal
  if(generate===undefined)generate=native?localInference:streamChat
  const diagram=diagramAssets()
  const theme=themePreference(dir),assets=webAssets('owner',theme)
  const address=()=>remote?.origin??'http://127.0.0.1:'+server.address().port
  let last=Date.now()
  const voice=remote?null:localVoice()
  const chats=history(dir,{rust:native})
  const branchAgent=remote?.restricted===true&&remote.branchAgent===true
  const attachments=generate===streamChat||generate===localInference||remote?.attachments===true
  let core,reader,runtime,files,actions
  try{
    files=remote?null:workspace(dir,chats,home)
    actions=branchAgent?branchWorkspace(dir,chats):files
    core=native?(ownerCore??createOwnerCore(dir)):null
    reader=native?createHistoryReader(dir,chats):null
    runtime=modelRuntime({chats,files:actions,models,attachments,memory,generate,invite,discover,launcher,
      desktop,rust:native,slot:core?.slot,reader,projectHome:!remote?home:undefined})
  }catch(error){
    reader?.stop();core?.stop();chats.close()
    throw error
  }
  const {share,occupied}=runtime
  const books=libraryAPI(chats,reader)
  let jobs
  function submitJob(data,expected){
    const key=data.request?.requestId
    if(typeof key==='string'&&runtime.reserved(key)&&!chats.tasks.has(key))
      return {status:409,body:{error:'Номер запроса уже используется.'}}
    if(typeof key==='string'&&chats.tasks.pending(key))
      return {status:409,body:{error:'Сначала проверьте результат записи.'}}
    return jobs.request(data,expected)
  }
  const queueChat=localCore?bindCore(core,async(request,expected)=>{
    if(request?.selection?.mode!=='chat'||request.allowMultiple!==undefined||!Array.isArray(expected))
      return {status:403}
    if(!jobs)return {status:503}
    await jobs.ready
    last=Date.now()
    return submitJob({action:'submit',request},expected)
  }):undefined
  async function terminalModels(){
    const [models,state]=await Promise.all([discover(),memory.snapshot()])
    return modelMenu(models,state.rows.map(row=>row.id))
  }
  const readBooks=terminalLibrary(books,chats.tasks,terminalModels)
  const terminal=localCore?{models:terminalModels,library:bindCore(core,async(input,signal)=>{
    if(!jobs)return {status:503}
    await jobs.ready
    signal.throwIfAborted()
    last=Date.now()
    return readBooks(input,signal)
  }),live:bindCore(core,async(request,expected,signal,emit)=>{
    if(request?.selection?.mode!=='chat'||request.allowMultiple!==undefined||!Array.isArray(expected))
      return {status:403}
    if(!jobs)return {status:503}
    await jobs.ready
    signal.throwIfAborted()
    const key=request.requestId
    if(runtime.reserved(key)||chats.tasks.has(key)||chats.tasks.pending(key))return {status:409}
    last=Date.now()
    return runtime.foreground('/turn',request,signal,()=>emit,undefined,undefined,expected)
  })}:undefined
  function stop(){
    jobs?.stop()
    try{runtime.stop()}finally{reader?.stop();core?.stop()}
  }
  const server=createServer(bindCore(core,async(req,res)=>{
    const send=(status,body)=>json(res,status,body)
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    let trusted=false
    try{trusted=remote?await remote.accepts(req):'http://'+req.headers.host===address()}
    catch{return send(403,{})}
    if(res.destroyed)return
    if(!trusted)return send(403,{})
    if(req.method==='GET'&&diagram(req.url,address(),res))return
    if(req.method==='GET'&&assets(req.url,res,remote?.provider??!!remote,remote?.restricted))return
    if(req.method!=='POST'||req.headers.origin!==address())return send(403,{})
    if(remote&&req.url==='/pair'){
      try{
        const result=remote.pair((await readBody(req,128)).code,req)
        if(remote.restricted)return send(result.status,result.status===200?{token:result.token}:{})
        // Only a trusted request that reached the pairing check can report a code mismatch.
        if(result===403)return send(403,{error:'invalid_code'})
        return send(result,result===200?{token}:{})
      }catch{return send(400,{})}
    }
    if(remote?.restricted){
      if(!remote.authenticated(req))return send(403,{})
      if(['/guest','/settings','/release','/load','/start'].includes(req.url))return send(403,{})
    }else if(req.headers['x-session']!==token)return send(403,{})
    if(req.url==='/session')return send(200,{})
    if(remote&&req.url==='/guest')return send(403,{})
    if(!['/memory','/guest','/jobs'].includes(req.url))last=Date.now()
    try {
      if(req.url==='/voice'||req.url==='/voice/status'){
        if(!voice)return send(403,{})
        if(req.url==='/voice/status')return send(200,{available:voice.available})
        const {pcm}=await readBody(req,voiceLimit)
        const cancel=new AbortController()
        res.once('close',()=>cancel.abort())
        const {status,body}=await voice.recognize(pcm,cancel.signal)
        if(!res.destroyed)send(status,body)
        return
      }
      if(req.url==='/files'&&!files)return send(403,{})
      if(req.url==='/turn'&&!actions)return send(403,{})
      if((req.url==='/jobs'||req.url==='/file-set')&&!jobs)return send(403,{})
      // A pair can own up to 1,000 annotations. Their IDs form the confirmation snapshot.
      const uploading=attachments&&req.url==='/send'
      const data=await readBody(req,uploading?attachmentBodyLimit:req.url==='/tree/import'?maxBytes:req.url==='/temporary'?2*1024*1024:req.url==='/files'?128*1024:req.url==='/delete-turn'?65536:32000)
      if(jobs?.ready)await jobs.ready
      if(res.destroyed)return
      if(branchAgent&&req.url==='/turn'&&(data.selection?.mode!=='agent'||data.model!==remote.agentModel))
        return send(403,{})
      if(branchAgent&&req.url==='/send'&&(data.agent!==undefined||data.selection!==undefined))
        return send(403,{})
      if(data.attachment!==undefined&&!uploading)return send(403,{})
      if(uploading&&JSON.stringify({...data,attachment:undefined}).length>32000)return send(413,{})
      if(req.url==='/jobs'){
        if(!['list','events'].includes(data.action))last=Date.now()
        if(data.action==='inspect')return send(200,{items:chats.tasks.inspect(files)})
        if(data.action==='checked'){
          if(data.confirm!==true||typeof data.requestId!=='string')return send(400,{})
          return send(chats.tasks.forget(data.requestId)?200:404,{})
        }
        const {status,body}=data.action==='submit'?submitJob(data):jobs.request(data)
        return send(status,body)
      }
      if(req.url==='/turn'&&typeof data.requestId==='string'&&chats.tasks.pending(data.requestId))
        return send(409,{code:'outcome_unknown',error:'Проверьте результат записи в разделе «Задачи».'})
      if(req.url==='/turn'&&typeof data.requestId==='string'&&chats.tasks.has(data.requestId))
        return send(409,{error:'Это задание уже принято в фоновую очередь.'})
      if(req.url==='/files')return send(200,await files.request(data))
      if(data.activeFile!==undefined&&(!files||req.url!=='/send'))return send(403,{})
      if(data.file!==undefined&&req.url==='/send'&&!files)return send(403,{})
      // Explicit owner import only. The streaming /temporary route never writes.
      if(req.url==='/tree/import'&&data.action==='saveTemporary')return send(200,chats.saveTemporary(data.turns))
      if(req.url==='/tree/import')return send(200,chats.importTree(data))
      const {model,roots}=data
      if(req.url==='/theme')return send(200,{theme:theme(data.theme)})
      // A dedicated route fails closed against an older host whose /delete
      // without a note would otherwise remove the entire conversation.
      if(req.url==='/delete-turn'){
        try{
          const view=chats.edit(req.url,data)
          runtime.prune(data.id,view)
          jobs?.prune(data.id,view)
          return send(200,view)
        }
        catch(error){
          if(['stale','anchored','branch'].includes(error.message)||error.code==='ENOENT')return send(409,{})
          throw error
        }
      }
      if(res.destroyed)return
      const controller=new AbortController()
      res.once('close',()=>controller.abort())
      if(req.url==='/tree/export')return send(200,reader?await reader.exportTree(data.id,data.view,controller.signal):chats.exportTree(data.id,data.view))
      if(libraryRoute(req.url)){
        try{
          const result=await books(req.url,data,controller.signal)
          if(res.destroyed)return
          if(req.url==='/read'&&actions&&data.fileTurn)result.activeFile=runtime.resumeFile(result,data.fileTurn)
          return send(200,result)
        }catch(error){
          if(req.url!=='/projects'||error.code==='storage'||error.code==='outcome_unknown')throw error
          const message=error instanceof ProjectError?error.message:'Не удалось изменить проект. Проверьте историю.'
          return send(400,{error:message})
        }
      }
      if(req.url==='/delete'){
        const view=chats.edit(req.url,data)
        if(!data.note){runtime.prune(data.id,view);jobs?.prune(data.id,view)}
        return send(200,view)
      }
      if(req.url==='/settings') return send(200,await models.settings(roots))
      if(req.url==='/guest'){
        if(data.action==='status')return send(200,runtime.guestStatus())
        last=Date.now()
        if(data.action==='close'){runtime.revoke();return send(200,{})}
        if(data.action!=='open')return send(400,{})
        try{return send(200,await share(model))}
        catch(error){return send(200,{error:error.message})}
      }
      if(req.url==='/memory')return send(200,await runtime.snapshot())
      if(req.url==='/catalog'||req.url==='/list'){
        const catalog=await runtime.catalog()
        if(localCore&&catalog.core?.tools)Object.assign(catalog.core,{editProfiles:true,draftProfiles:true,editMemory:true,editVariants:editProfiles})
        if(localCore&&core.readerIds&&catalog.core?.tools)catalog.core.readers=core.readerIds
        if(localCore&&core.editReview&&catalog.core?.tools)catalog.core.editReview=core.editReview
        if(native&&remote){
          // A remote catalog never carries desktop capabilities or private
          // skill names. Branch prompts require a separate explicit opt-in.
          delete catalog.core
          catalog.remoteCore={version:1,engine:'rust',treeShape:1,
            ...(branchAgent&&{branch:{editVariants:editProfiles,draftProfiles:true}})}
        }
        if(attachments)catalog.attachments=attachmentSupport
        if(!jobs)delete catalog.ownerTasks
        if(branchAgent)catalog.agentScope='branch'
        return send(200,req.url==='/list'?{...catalog,chats:reader?await reader.list(controller.signal):chats.list(),theme:theme()}:catalog)
      }
      if(res.destroyed)return
      if(req.url==='/ideas'||req.url==='/reflect'){
        // Keep ordinary JSON for older clients, cached results and preflight errors.
        let emit
        const report=req.url==='/reflect'&&data.progress===true ? progress=>{
          if(res.destroyed)return
          emit??=stream(res)
          emit({progress})
        } : undefined
        const {status,body}=await runtime.analyze(req.url,data,controller.signal,report)
        if(res.destroyed)return
        if(emit){emit(body);res.end()}
        else send(status,body)
        return
      }
      if(req.url==='/title'){
        const result=await runtime.title(data,controller.signal)
        if(!res.destroyed)send(200,result)
        return
      }
      const {status,error,streamed,body}=await runtime.foreground(req.url,data,controller.signal,()=>stream(res))
      if(res.destroyed)return
      if(streamed)res.end()
      else send(status,error?{error}:body??{})
    }catch(error){failure(res,error)}
  }))
  // A losing double-launch must not mark the active owner's jobs interrupted.
  server.once('listening',bindCore(core,()=>{
    if(files&&primary)jobs=backgroundJobs({runtime,chats,store:chats.tasks,rust:native})
  }))
  server.once('close',()=>{stop();chats.close()})
  return {server,stop,share:remote?undefined:share,queueChat,terminal,url:()=>remote?address()+'/':address()+'/#'+token,idle:()=>!remote&&!jobs?.busy()&&!occupied()&&Date.now()-last>3600000}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const base=dataDirectory()
  const personal=process.argv.includes('--remote')
  let remote=null
  const cloud=process.argv.includes('--public')
  const quick=process.argv.includes('--quick')
  const guest=process.argv.includes('--guest')
  const view=guest?'guest':process.argv.includes('--math')?'math':''
  const rust=process.argv.includes('--rust')
  const network=[personal,cloud,quick].filter(Boolean).length
  const pack=rust&&!network&&process.env.KEPOS_EDITOR_PACK
  const editReview=rust&&!network&&process.env.KEPOS_EDIT_REVIEW
  if(editReview&&!['serial','parallel'].includes(editReview)){
    console.error('KEPOS_EDIT_REVIEW допускает serial или parallel.')
    process.exit(1)
  }
  if(rust&&(network>1||view)){
    console.error('--rust требует основной режим Kepos или ровно один личный удалённый режим.')
    process.exit(1)
  }
  const link=process.env.KEPOS_LINK
  const port=ownerPort(view)
  const tryReopen=async()=>{
    try{
      if(!await reopen(base,link,rust))return
      if(pack)console.log('Набор навыков уже работающего Kepos не изменён. Для замены перезапустите сервер.')
      if(editReview)console.log('Проверки уже работающего Kepos не изменены. Перезапустите сервер.')
      console.log('Kepos уже работает · http://127.0.0.1:'+port+'/ · Открываю вкладку.')
      process.exit(0)
    }catch(error){console.error(error.message);process.exit(1)}
  }
  if(!network&&!view)await tryReopen()
  let core=rust?createOwnerCore(join(base,'conversations')):null
  if(core){
    try{checkHistoryBinary();checkWriterBinary();checkInferenceBinary();checkCatalogBinary();checkMemoryBinary();await core.checkCore()}
    catch{
      core.stop()
      console.error('Ядро Rust не ответило. Выполните make kepos-core и повторите запуск.')
      process.exit(1)
    }
    if(pack){
      try{core=await withEditorPack(core,pack)}
      catch(error){core.stop();console.error(error.message);process.exit(1)}
    }
    if(editReview)core=Object.freeze({...core,editReview})
  }
  // Validate local workers before contacting a tunnel provider. Do not
  // reopen a local desktop session when a remote mode was requested.
  try{
    if(quick)remote=quickAccess(process.env.KEPOS_EMAIL)
    else if(cloud)remote=cloudflareAccess(await prepareCloudflare())
    else if(personal)remote=personalAccess(readRemoteConfig())
  }catch(error){core?.stop();console.error(error.message);process.exit(1)}
  let app
  try{
    app=conversationServer(join(base,'conversations'),undefined,
      process.env.QWEN_START_COMMAND||join(base,'start.command'),undefined,undefined,undefined,remote,homedir(),!view,rust,core)
  }catch(error){
    core?.stop()
    console.error('Не удалось открыть Kepos. '+error.message)
    process.exit(1)
  }
  process.once('exit',app.stop)
  const startURL=(target)=>view?app.url().replace('/#','/?view='+view+'#'):launchAddress(app.url(),target)
  const open=target=>{
    const command=process.platform==='linux'?'/usr/bin/xdg-open':'/usr/bin/open'
    const browser=spawn(command,[startURL(target)],{stdio:'ignore'})
    // The URL contains a session token. Never print the spawn error or its arguments.
    browser.once('error',()=>console.error('Не удалось запустить '+command+'. Проверьте установку браузера.'))
    browser.once('exit',code=>{
      if(code!==0)console.error('Не удалось открыть Kepos. Проверьте браузер по умолчанию.')
    })
  }
  for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.once(sig,()=>process.exit(0))
  if(remote){
    const run=quick?runQuick:cloud?runCloudflare:runRemote
    try{await run(app,remote)}
    catch(error){console.error(error.message);process.exitCode=1}
  }else{
    app.server.once('error',async error=>{
      if(error.code==='EADDRINUSE'&&!view){
        // Two launchers can both pass the initial check before either binds.
        for(let i=0;i<5;i++){
          await new Promise(resolve=>setTimeout(resolve,100))
          await tryReopen()
        }
        console.error('Порт '+port+' занят. Проверьте, какая программа его использует. Если это старая версия Kepos, остановите её через Ctrl+C и повторите запуск.')
      }else console.error(error.message)
      process.exit(1)
    })
    app.server.listen(port,'127.0.0.1',async()=>{
      if(!view){
        try{
          const launcher=await listenForReopen(base,open,rust,app.queueChat,app.terminal)
          app.server.once('close',()=>launcher.close())
        }catch{
          console.error('Не удалось включить повторный запуск. Чтобы открыть вкладку, нажмите Enter в этом терминале.')
        }
      }
      if(guest&&process.env.MODEL){
        try{await app.share(process.env.MODEL)}
        catch(error){console.error(error.message)}
      }
      try{open(link)}catch(error){
        console.error(error.message)
        app.server.close()
        process.exitCode=1
        return
      }
      console.log('Kepos · http://127.0.0.1:'+app.server.address().port+'/ · Открываю браузер. Для выхода нажмите Ctrl+C.')
      if(rust)console.log('Kepos Core · Rust · контекст чата, создание и правки файлов в режиме «Агент».')
      if(core?.readerIds)console.log('Навыки чтения · '+core.readerIds.join(' · '))
      if(core?.editReview)console.log('Две проверки каждой точечной правки · '+core.editReview)
      if(!process.stdin.isTTY)process.stdin.on('data',()=>open())
      else if(!view){
        console.log('Enter снова откроет Kepos. Можно вставить ссылку на беседу и нажать Enter.')
        const input=createInterface({input:process.stdin,output:process.stdout})
        input.on('SIGINT',()=>process.exit(0))
        input.on('line',line=>{
          try{open(line.trim())}catch(error){console.error(error.message)}
        })
        app.server.once('close',()=>input.close())
      }
      setInterval(()=>{if(app.idle()) process.exit(0)},60000).unref()
    })
  }
}
