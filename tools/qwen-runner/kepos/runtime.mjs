// Coordinate use of a local model for this server. The guest receives only a
// model, its memory probe, generation and a read-only owner occupancy check.
import {applyAttachment} from './attachments.mjs'
import {isAbsolute} from 'node:path'
import {lstatSync} from 'node:fs'
import {harness} from './harness.mjs'
import {projectReviews} from './project-review.mjs'
import {aggregate} from './task-budget.mjs'
import {reserveNative} from './core-context.mjs'
import {nativeProvider} from './core-provider.mjs'
import {nativeReflection} from './core-reflection.mjs'
import {beginNative} from './core-history.mjs'
import {nativeReply} from './core-chat.mjs'
import {withCore} from './core-transport.mjs'
import {agentSettings,minThinkingTokens,maxThinkingChars} from './strategy-settings.mjs'
import {turnProtocol,validTurn} from './turn-protocol.mjs'
import {fileReview} from './file-review.mjs'
import {hasSandbox,supportsGameProbe} from './smoke.mjs'
import {turnLedger} from './turn-stream.mjs'
import {budget} from './power.mjs'
import {replyChoice,replySettings} from './prompt.mjs'
import {needsConfirmation} from '../memory.mjs'
import {titleMessages} from '../titles.mjs'
import {reflectionLimit,reflectionTokens,reflectionError,reflectionProgress} from './reflection.mjs'
import {ideaLimit,ideaTokens} from './ideas.mjs'

const residentId=model=>model?.startsWith('llama:')?'llama':model

// The owner's explicit opt-in is checked after validation. No copy of the
// side channel enters the completed turn, next prompt or file generator.
function thoughtStream(emit,signal){
  let remaining=maxThinkingChars
  return chunk=>{
    signal.throwIfAborted()
    if(remaining<0||typeof chunk!=='string'||!chunk)return
    const thinking=chunk.slice(0,remaining)
    remaining-=chunk.length
    emit(remaining<0?{thinking,truncated:true}:{thinking})
  }
}

// The text executor has no workspace, tool router, agent strategy or history
// writer in scope. Manual review supplies ordinary messages prepared upstream.
async function generateText({generate,model,messages,signal,emit,power,preview,quietThinking,reportContext,reserve}){
  const thinking=preview?thoughtStream(emit,signal):quietThinking?()=>{}:undefined
  let text=''
  const result=await generate(model,messages,signal,chunk=>{
    signal.throwIfAborted()
    text+=chunk
    if(text.length>64000)throw Error('context')
    emit({text:chunk})
  },power.limit,{power,thinking,...(reserve?{reserve}:{}),
    context:reportContext?context=>{if(!signal.aborted)emit({context})}:undefined,
    report:meter=>{if(!signal.aborted)emit({meter})}})
  if(!text.trim()||signal.aborted)throw Error('aborted')
  if(result?.finishReason==='length'){
    const notice='\n\n[Достигнут лимит ответа]'
    if(text.length+notice.length<=64000){text+=notice;emit({text:notice})}
  }
  return {text,energy:result?.energy}
}

export function modelRuntime({chats,files,models,attachments=false,memory,generate:provider,invite,discover,launcher,desktop,rust=false,slot,reader,projectHome}){
  const projects=projectHome&&rust&&files?projectReviews(projectHome,chats):null
  // Engine selection is independent of the client's transport.
  const generate = rust
    ? (id,messages,signal,emit,limit,meter,schema)=>provider(id,messages,signal,emit,limit,meter,schema,meter?.reserve??reserveNative,nativeProvider)
    : provider
  let busy=false,guest,naming,extracting,recentTurn,stopped=false
  const shutdown=new AbortController()
  // Only a failed create on the immediately preceding turn of this branch
  // may be continued. Imported history has no corresponding local permission.
  const fileTurns=new Map()
  function resumeFile(view,turn){
    const file=fileTurns.get(turn)?.activeFile
    if(file&&view.turns.some(t=>t.id===turn&&t.branch===view.branch)&&
        files.currentReceipt(view,turn,file.name))return file
  }
  const localTurn=turnLedger(chats,resumeFile)
  let activeRequest
  const reserved=id=>activeRequest===id||localTurn.has(id)||!!review?.has(id)
  const review=files&&chats.tasks&&files.fileSet?fileReview({chats,files,generate,shutdown:shutdown.signal,rust,reader}):null
  function prune(id,view){
    if(!files)return
    review?.prune(id)
    projects?.prune(id,view)
    files.prune(id,view)
    const branches=new Set(view.deleted?[]:['root',...view.branches.map(b=>b.id)])
    const turns=new Set(view.turns?.map(turn=>turn.id))
    for(const [turn,entry] of fileTurns){
      if(entry.id===id&&(!branches.has(entry.branch)||(entry.branch===view.branch&&!turns.has(turn))))
        fileTurns.delete(turn)
    }
  }
  const occupied=()=>busy||!!guest?.busy
  const withModel=(signal,onBusy,use)=>slot?slot.run(signal,onBusy,use):use(signal)
  async function memoryGate(model,purpose,allowMultiple){
    if(memory.admission){
      const decision=await memory.admission(model,purpose,allowMultiple)
      if(decision==='allow')return
      return {status:decision==='defer'?409:412}
    }
    const state=await memory.snapshot()
    const target=residentId(model)
    if(purpose==='automatic'&&!state.rows.some(r=>r.id===target))return {status:409}
    if(purpose==='load'&&state.rows.some(r=>r.id==='llama'))return {status:412}
    if(allowMultiple!==true&&needsConfirmation(state,target))return {status:412}
  }
  const blocked=()=>({status:409,error:'Модель занята в другом окне Kepos.',slotBusy:true})
  const canLaunch=()=>isAbsolute(launcher)&&!!lstatSync(launcher,{throwIfNoEntry:false})?.isFile()

  async function share(model){
    if(stopped||occupied()||guest?.active||typeof model!=='string')throw Error('Проверьте выбор модели и дождитесь завершения ответа.')
    naming?.abort()
    extracting?.abort()
    busy=true
    try{
      guest=await invite({model,generate:provider,memory,ownerBusy:()=>busy,...(slot?{withModel}:{})})
      if(stopped)guest.close()
      return guest.status()
    }finally{busy=false}
  }

  // Only the last completed turn may request a title. Foreground work always
  // wins. An unavailable title leaves the immediately usable local label.
  async function title(data,disconnected){
    if(extracting||!recentTurn||data.turn!==recentTurn||occupied()||guest?.active)return {}
    recentTurn=undefined
    const cancel=naming=new AbortController()
    const signal=AbortSignal.any([disconnected,cancel.signal,AbortSignal.timeout(12000)])
    try{
      const job=rust&&reader?.title?await reader.title(data,signal):chats.titleRequest(data)
      if(!job||signal.aborted)return {}
      return await withModel(signal,()=>({}),async operation=>{
        if(await memoryGate(job.model,'automatic')||operation.aborted)return {}
        let raw=''
        await generate(job.model,titleMessages(job),operation,chunk=>{
          raw+=chunk
          if(raw.length>200)cancel.abort()
        },32)
        return operation.aborted?{}:{title:job.apply(raw)}
      })
    }catch{return {}}
    finally{if(naming===cancel)naming=undefined}
  }

  // Lower priority than foreground actions, including requests from another tab.
  async function analyze(route,data,disconnected,report){
    const reflect=route==='/reflect'
    const {model,auto}=data
    if(typeof model!=='string'||!model||model.length>170||(reflect?auto:typeof data.turn!=='string'))return {status:400}
    const planned=reflect&&rust&&reader?.reflection?await reader.reflection(data.id,disconnected):undefined
    let job=planned??(!reflect?chats.ideaRequest(data):rust?chats.prepareReflection(data):chats.reflectionRequest(data))
    if(job.ideas||job.topics)return {status:200,body:job}
    if(stopped||occupied()||extracting||guest?.active||(auto&&naming))return {status:409}
    naming?.abort()
    const cancel=extracting=new AbortController()
    const signal=AbortSignal.any([shutdown.signal,disconnected,cancel.signal,AbortSignal.timeout(120000)])
    async function run(signal){
      const denied=await memoryGate(model,auto?'automatic':'use',data.allowMultiple)
      if(denied)return denied
      signal.throwIfAborted()
      if(reflect&&rust&&!planned)job=await nativeReflection(job,signal)
      const progress=reflect&&report?reflectionProgress(job.pending,report):null
      let raw=''
      await generate(model,job.messages,signal,chunk=>{
        signal.throwIfAborted()
        raw+=chunk
        if(raw.length>(reflect?reflectionLimit:ideaLimit))throw Error('limit')
        progress?.(chunk)
      },reflect?reflectionTokens:ideaTokens)
      signal.throwIfAborted()
      if(progress)report({phase:'checking',total:job.pending})
      return {status:200,body:await job.apply(raw)}
    }
    try{
      return await withModel(signal,blocked,run)
    }catch(error){
      if(cancel.signal.aborted)return reflect&&report?{status:409,body:{error:'Рефлексия прервана.'}}:{status:409}
      if(reflect&&signal.aborted)return {status:200,body:{error:'Модель не успела завершить рефлексию. Попробуйте ещё раз.'}}
      if(error.message==='context'||error.message==='stale'||error.code==='ENOENT')throw error
      return {status:200,body:{error:reflect?reflectionError:'Не удалось извлечь тезисы с точными цитатами. Повторите попытку.'}}
    }finally{extracting=undefined}
  }

  // One owner request, with context supplied by the temporary window only.
  // This path never opens a conversation or starts title or idea generation.
  async function temporaryJob(data,signal){
    const {turns,question,replyLength}=data
    if(!Array.isArray(turns)||turns.length>12)throw Error('turns')
    const messages=[]
    for(const item of turns){
      if(typeof item?.question!=='string'||typeof item.answer!=='string'||
         item.question.length>8000||item.answer.length>64000)throw Error('turn')
      messages.push({role:'user',content:item.question},{role:'assistant',content:item.answer})
    }
    messages.push({role:'user',content:question})
    const {system,...plan}=rust?await withCore(signal,request=>nativeReply(request,data,question)):
      replySettings(question,replyLength)
    messages.unshift({role:'system',content:system})
    return {messages,...plan}
  }

  // Legacy clients retain explicit manual review and text-only chat. Never
  // infer agency from a missing field or accept v1 selections over /send.
  function legacyAdmission(data,temporary){
    const {model,question}=data
    if(typeof question!=='string'||!question.trim()||question.length>8000||
       typeof model!=='string'||model.length>170)return {status:400}
    if((temporary||!files)&&(data.agent!==undefined||data.file!==undefined||data.activeFile!==undefined||
       data.selection!==undefined))return {status:403}
    if(['selection','protocol','mode','strategy','target','requestId','thinking'].some(key=>key in data))
      return {status:400}
    if(data.replyThinking!==undefined&&(typeof data.replyThinking!=='boolean'||temporary||
        data.file!==undefined||data.agent!==undefined))return {status:400}
    if(data.file!==undefined&&data.agent!==undefined)return {status:400}
    if(data.activeFile!==undefined||(data.agent!==undefined&&agentSettings(data.agent).strategy!=='chat'))
      return {status:400,error:'Обновите вкладку Kepos и выберите «Агент», чтобы поручить действие.'}
  }

  async function agentAnswer({data,selection,messages,signal,emit,power,preview,finish,previous,destination,deadline,conversational}){
    const {target,...agent}=selection
    const action={...data,activeFile:target}
    const last=fileTurns.get(previous?.id)
    const retry=last&&last.id===data.id&&last.branch===data.branch?last.retry:undefined
    const task=await harness({data:action,files,previous,retry,messages,generate,signal,emit,power,agent,preview,deadline,rust,conversational})
    signal.throwIfAborted()
    if(task.conversation)return task
    const journal=task.publication&&chats.tasks
    journal?.prepare(data.requestId,destination,[task.publication])
    let result,saved,publishing
    try{
      saved=finish(destination=>{
        publishing=destination
        result=task.finish(destination)
        return result.text
      },task.energy,()=>result.execution,data.requestId)
    }catch(error){
      // A file publish and SQLite COMMIT are distinct operations. Never
      // advertise an unrecorded file as safe to retry or edit.
      if(result?.activeFile)files.bind({...publishing,name:result.activeFile.name},null)
      if(publishing&&(!result||result.activeFile))
        throw Object.assign(Error('publication'),{code:'outcome_unknown'})
      journal?.forget(data.requestId)
      throw error
    }
    const {branch}=data
    if(result.activeFile)files.bind({id:saved.id,branch,name:result.activeFile.name},saved.turn)
    if(retry)fileTurns.delete(previous.id)
    if(result.retry||result.activeFile){
      if(fileTurns.size>=64)fileTurns.delete(fileTurns.keys().next().value)
      fileTurns.set(saved.turn,{id:saved.id,branch,retry:result.retry,activeFile:result.activeFile})
    }
    recentTurn=saved.turn
    emit({text:result.text})
    emit({...saved,execution:result.execution,activeFile:result.activeFile})
    return {streamed:true}
  }

  async function answer(data,disconnected,openStream,temporary,selection,expected,inspect=false){
    const {model}=data
    const signal=AbortSignal.any([shutdown.signal,disconnected,AbortSignal.timeout(300000)])
    signal.throwIfAborted()
    const deadline=Date.now()+300000
    const replyThinking=selection?.mode==='chat'?data.thinking:data.replyThinking
    const input={...data,replyThinking}
    let prepared
    try{
      prepared=temporary?await temporaryJob(data,signal):
        rust?await beginNative(chats,input,signal,reader,expected):chats.begin(input)
    }catch(error){
      if(expected!==undefined&&['ENOENT','branch','stale'].includes(error.code||error.message))
        return {status:409,error:'Ветка изменилась. Проверьте историю.'}
      throw error
    }
    const {messages,maxTokens,finish,previous,destination,reserve}=prepared
    if(data.attachment!==undefined){
      try{await applyAttachment(data.attachment,messages,signal)}
      catch(error){return {status:400,error:error.message}}
    }
    let file
    if(data.file!==undefined){
      if(temporary||!files)return {status:403}
      try{file=files.prepare(data,messages)}
      catch{return {status:400,error:'Не удалось прочитать выбранный файл. Проверьте его имя, размер и доступ в панели «Файл».'}}
    }
    const power=prepared.reply?.power??budget(data.power,maxTokens)
    const preview=prepared.reply?.preview??((selection?data.thinking:data.agent?.thinking)===true && (power.limit??Infinity)>=minThinkingTokens)
    // Text terminals request reasoning without receiving the intermediate stream.
    const quietRequested=!selection&&data.replyThinking===true
    const quietThinking=prepared.reply?.quietThinking??(quietRequested&&(power.limit??Infinity)>=minThinkingTokens)
    if(quietRequested&&!quietThinking)return {status:400}
    const emit=openStream()
    const conversational=inspect&&!!projectHome&&selection?.mode==='agent'
    let routeEnergy,answerOnly=false
    const total=energy=>routeEnergy?aggregate([routeEnergy,energy].filter(Boolean),2):energy
    if(conversational&&projects){
      const read=await projects.route({data,signal,messages,generate,power,emit,readSelected:files.readSelected})
      routeEnergy=read?.routeEnergy
      answerOnly=!!read&&!read.execution
      if(read?.execution){
        let text=read.text,energy=routeEnergy
        if(read.messages){
          emit({stage:read.stage})
          const result=await generateText({generate,model,signal,emit,power,preview:false,quietThinking:preview,
            reportContext:true,messages:read.messages})
          energy=total(result.energy)
          text=result.text
          if(read.text&&text.length+read.text.length+2<=64000){
            const footer='\n\n'+read.text
            text+=footer
            emit({text:footer})
          }
        }else emit({text})
        signal.throwIfAborted()
        read.assertCurrent?.()
        const saved=finish(text,energy,read.execution,data.requestId)
        read.bind?.(saved)
        recentTurn=saved.turn
        emit({...saved,execution:read.execution})
        return {streamed:true}
      }
    }
    if(selection?.mode==='agent'&&!answerOnly){
      const task=await agentAnswer({data,selection,messages,signal,emit,power,preview,finish,previous,destination,deadline,conversational})
      if(!task.conversation)return task
      routeEnergy=task.energy
    }
    if(conversational)emit({stage:'Отвечаю…'})
    const result=await generateText({generate,model,messages,signal,emit,power,preview,quietThinking,reserve,reportContext:!temporary&&!!files})
    const text=result.text,energy=total(result.energy)
    if(temporary){
      emit({id:'temporary',energy})
      return {streamed:true}
    }
    const execution=conversational?{mode:'agent',operation:'answer',outcome:'completed'}:selection?{mode:'chat',outcome:'completed'}:undefined
    const saved=finish(text,energy,execution,data.requestId)
    if(fileTurns.get(previous?.id)?.retry)fileTurns.delete(previous.id)
    recentTurn=saved.turn
    emit(file?{...saved,file}:execution?{...saved,execution}:saved)
    return {streamed:true}
  }

  async function release(data){
    const {id,key,confirm}=data
    if(confirm!==true||typeof key!=='string'||typeof id!=='string')return {status:400}
    try{
      await memory.release(data)
      if(residentId(guest?.model)===id)guest.close()
      return {status:200}
    }catch(error){return {status:200,error:error.message}}
  }

  async function load(id,disconnected){
    try{
      const model=await models.start(id,AbortSignal.any([disconnected,shutdown.signal]))
      return {status:200,body:{model}}
    }catch(error){
      const messages=new Map([
        ['occupied','Порт 8080 занят. Выгрузите текущую модель llama.cpp и повторите выбор.'],
        ['model','Модель не найдена. Проверьте папки в настройках и обновите список.'],
        ['binary','Не удалось запустить llama-server. Проверьте установку и права на запуск.'],
        ['memory','Для запуска модели недостаточно памяти. Выгрузите другие модели.'],
        ['missing','Не найден файл модели, часть GGUF или адаптер. Проверьте пути.'],
        ['timeout','Модель не загрузилась за три минуты. Проверьте память и повторите выбор.'],
        ['mismatch','Сервер сообщил о другой модели. Проверьте файл и настройки запуска.'],
      ])
      return {status:200,error:messages.get(error.message)??'Сервер модели завершился при запуске. Проверьте GGUF и параметры запуска.'}
    }
  }

  async function foreground(route,data,disconnected,openStream,guard,admit,expected){
    if(data.attachment!==undefined){
      if(!attachments||route!=='/send'||data.file!==undefined||data.agent!==undefined||data.activeFile!==undefined)
        return {status:403}
      if(typeof data.model!=='string'||!data.model.startsWith('ollama:'))
        return {status:400,error:'Выберите модель Ollama с поддержкой изображений.'}
    }
    let inference=data
    if(route==='/file-set'){
      if(!review)return {status:403}
      inference=review.modelRequest(data)
      if(!inference)return review.handle(data,disconnected)
      if(!validTurn(inference,rust)||inference.selection.mode!=='agent')return {status:400}
      if(localTurn.has(inference.requestId))return {status:409,error:'Номер запроса уже использован.'}
    }else if(route==='/turn'){
      if(!files)return {status:403}
      if(!validTurn(data,rust))return {status:400}
      if(review?.has(data.requestId))return {status:409,error:'Запрос занят подготовкой файлов.'}
      try{
        budget(data.power)
        replyChoice(data.replyLength)
      }catch{return {status:400}}
    }else if(route==='/send'||route==='/temporary'){
      const denied=legacyAdmission(data,route==='/temporary')
      if(denied)return denied
    }else if(!['/release','/load','/start'].includes(route))return {status:400}
    if(occupied()||stopped)return {status:409}
    naming?.abort()
    extracting?.abort()
    recentTurn=undefined
    busy=true
    activeRequest=inference.requestId
    async function run(disconnected){
      if(stopped||disconnected.aborted)return {status:400}
      if(admit&&!admit())return {status:409,deferred:true}
      if(route==='/release')return await release(data)
      const loading=route==='/load'||route==='/start'
      const switching=loading||typeof inference.model==='string'&&inference.model.startsWith('ollama:')
      if(switching){
        const denied=await memoryGate(loading?'llama':inference.model,loading?'load':'use',inference.allowMultiple)
        if(denied)return denied
      }
      if(disconnected.aborted||stopped)return {status:400}
      if(guard&&!guard())return {status:409,error:'Ветка изменилась. Проверьте историю.'}
      if(route==='/file-set')return await review.handle(data,disconnected)
      if(route==='/turn')return await localTurn(data,openStream,start=>answer(data,disconnected,start,false,data.selection,expected,!guard&&!admit&&expected===undefined))
      if(route==='/send'||route==='/temporary')return await answer(data,disconnected,openStream,route==='/temporary')
      if(route==='/start'&&!canLaunch())return {status:400}
      if(route==='/load'&&typeof data.id!=='string')return {status:400}
      return await load(route==='/load'?data.id:undefined,disconnected)
    }
    try{
      return await withModel(disconnected,blocked,run)
    }finally{busy=false;activeRequest=undefined}
  }

  function stop(){
    if(stopped)return
    stopped=true
    shutdown.abort()
    review?.prune()
    naming?.abort()
    extracting?.abort()
    guest?.close()
    models.stop()
  }
  return {
    share,stop,occupied,title,analyze,foreground,resumeFile,prune,reserved,
    ...(slot?{queueTurn:(data,signal,open,guard,admit,expected)=>foreground('/turn',data,signal,open,guard,admit,expected)}:{}),
    guestStatus:()=>guest?.status()||{},revoke:()=>guest?.close(),
    catalog:async(readyModels)=>{
      const ready=readyModels??await discover()
      const core=rust && {version:1,engine:'rust',context:true,tools:!!files,recovery:!!review,gameProbe:!!files&&supportsGameProbe(),conditionalRepair:!!files&&hasSandbox(),outputCheck:!!files&&hasSandbox()}
      return {replyThinking:true,...(projects?{projectReview:1}:{}),...(core?{core}:{}),...(files?{turnProtocol,agentAvailable:true,...(review?{ownerTasks:1}:{})}:{}),models:desktop?await models.options(ready):ready,canLaunch:!!desktop&&canLaunch(),guest:!!guest?.active}
    },
    snapshot:async()=>({...await memory.snapshot(),busy:occupied()||!!(await slot?.busy())})
  }
}
