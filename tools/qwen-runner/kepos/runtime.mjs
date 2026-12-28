// Coordinate use of a local model for this server. The guest receives only a
// model, its memory probe, generation and a read-only owner occupancy check.
import {isAbsolute} from 'node:path'
import {lstatSync} from 'node:fs'
import {candidate,harness} from './harness.mjs'
import {agentSettings,minThinkingTokens,maxThinkingChars} from './strategy-settings.mjs'
import {budget} from './power.mjs'
import {replySettings} from './prompt.mjs'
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

export function modelRuntime({chats,files,models,memory,generate,invite,discover,launcher,desktop}){
  let busy=false,guest,naming,extracting,recentTurn,stopped=false
  const shutdown=new AbortController()
  // Only a failed create on the immediately preceding turn of this branch
  // may be continued. Imported history has no corresponding local permission.
  const fileTurns=new Map()
  function resumeFile(view,turn){
    const file=fileTurns.get(turn)?.activeFile
    if(file&&view.turns.some(t=>t.id===turn&&t.branch===view.branch))return file
  }
  const occupied=()=>busy||!!guest?.busy
  const canLaunch=()=>isAbsolute(launcher)&&!!lstatSync(launcher,{throwIfNoEntry:false})?.isFile()

  async function share(model){
    if(stopped||occupied()||guest?.active||typeof model!=='string')throw Error('Проверьте выбор модели и дождитесь завершения ответа.')
    naming?.abort()
    extracting?.abort()
    busy=true
    try{
      guest=await invite({model,generate,memory,ownerBusy:()=>busy})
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
      const job=chats.titleRequest(data)
      if(!job||!(await memory.snapshot()).rows.some(r=>r.id===residentId(job.model))||signal.aborted)return {}
      let raw=''
      await generate(job.model,titleMessages(job),signal,chunk=>{
        raw+=chunk
        if(raw.length>200)cancel.abort()
      },32)
      return signal.aborted?{}:{title:job.apply(raw)}
    }catch{return {}}
    finally{if(naming===cancel)naming=undefined}
  }

  // Lower priority than foreground actions, including requests from another tab.
  async function analyze(route,data,disconnected,report){
    const reflect=route==='/reflect'
    const {model,auto}=data
    if(typeof model!=='string'||!model||model.length>170||(reflect?auto:typeof data.turn!=='string'))return {status:400}
    const job=reflect?chats.reflectionRequest(data):chats.ideaRequest(data)
    if(job.ideas||job.topics)return {status:200,body:job}
    if(stopped||occupied()||extracting||guest?.active||(auto&&naming))return {status:409}
    naming?.abort()
    const cancel=extracting=new AbortController()
    const signal=AbortSignal.any([shutdown.signal,disconnected,cancel.signal,AbortSignal.timeout(120000)])
    try{
      const state=await memory.snapshot()
      if(auto&&!state.rows.some(row=>row.id===residentId(model)))return {status:409}
      if(data.allowMultiple!==true&&needsConfirmation(state,residentId(model)))return {status:412}
      signal.throwIfAborted()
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
      return {status:200,body:job.apply(raw)}
    }catch(error){
      if(cancel.signal.aborted)return reflect&&report?{status:409,body:{error:'Рефлексия прервана.'}}:{status:409}
      if(reflect&&signal.aborted)return {status:200,body:{error:'Модель не успела завершить рефлексию. Попробуйте ещё раз.'}}
      if(error.message==='context'||error.message==='stale'||error.code==='ENOENT')throw error
      return {status:200,body:{error:reflect?reflectionError:'Не удалось извлечь тезисы с точными цитатами. Повторите попытку.'}}
    }finally{extracting=undefined}
  }

  // One owner request, with context supplied by the temporary window only.
  // This path never opens a conversation or starts title or idea generation.
  function temporaryJob({turns,question,replyLength}){
    if(!Array.isArray(turns)||turns.length>12)throw Error('turns')
    const {system,maxTokens}=replySettings(question,replyLength)
    const messages=[{role:'system',content:system}]
    for(const item of turns){
      if(typeof item?.question!=='string'||typeof item.answer!=='string'||
         item.question.length>8000||item.answer.length>64000)throw Error('turn')
      messages.push({role:'user',content:item.question},{role:'assistant',content:item.answer})
    }
    messages.push({role:'user',content:question})
    return {messages,maxTokens}
  }

  async function answer(data,disconnected,openStream,temporary){
    const {model,question}=data
    if(typeof question!=='string'||!question.trim()||question.length>8000||
       typeof model!=='string'||model.length>170)return {status:400}
    if(data.agent!==undefined&&(temporary||!files||data.file!==undefined))return {status:403}
    const agent=agentSettings(data.agent)
    const signal=AbortSignal.any([shutdown.signal,disconnected,AbortSignal.timeout(300000)])
    signal.throwIfAborted()
    const {messages,maxTokens,finish,previous}=temporary?temporaryJob(data):chats.begin(data)
    let file
    if(data.file!==undefined){
      if(temporary||!files)return {status:403}
      try{file=files.prepare(data,messages)}
      catch{return {status:400,error:'Не удалось прочитать выбранный файл. Проверьте его имя, размер и доступ в панели «Файл».'}}
    }
    const power=budget(data.power,maxTokens)
    const preview=data.agent?.thinking===true && (power.limit??Infinity)>=minThinkingTokens
    const emit=openStream()
    const intent=!temporary && files && !file && agent.strategy!=='chat' && candidate(data,previous,fileTurns.get(previous?.id)?.retry)
    if(intent){
      const task=await harness({data,files,intent,messages,generate,signal,emit,power,agent,preview})
      if(task){
        signal.throwIfAborted()
        let result
        const saved=finish(target=>{
          result=task.finish(target)
          return result.text
        },task.energy)
        if(fileTurns.get(previous?.id)?.retry)fileTurns.delete(previous.id)
        if(result.retry||result.activeFile){
          if(fileTurns.size>=64)fileTurns.delete(fileTurns.keys().next().value)
          fileTurns.set(saved.turn,{retry:result.retry,activeFile:result.activeFile})
        }
        recentTurn=saved.turn
        emit({text:result.text})
        emit({...saved,activeFile:result.activeFile})
        return {streamed:true}
      }
    }
    const thinking=preview?thoughtStream(emit,signal):undefined
    let text=''
    const result=await generate(model,messages,signal,chunk=>{
      signal.throwIfAborted()
      text+=chunk
      if(text.length>64000)throw Error('context')
      emit({text:chunk})
    },power.limit,{power,thinking,
      context:!temporary&&files?context=>{if(!signal.aborted)emit({context})}:undefined,
      report:meter=>{if(!signal.aborted)emit({meter})}})
    if(!text.trim()||signal.aborted)throw Error('aborted')
    if(temporary){
      emit({id:'temporary',energy:result?.energy})
      return {streamed:true}
    }
    const saved=finish(text,result?.energy)
    if(fileTurns.get(previous?.id)?.retry)fileTurns.delete(previous.id)
    recentTurn=saved.turn
    emit(file?{...saved,file}:saved)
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

  async function foreground(route,data,disconnected,openStream){
    if(!['/release','/load','/start','/send','/temporary'].includes(route))return {status:400}
    if(occupied()||stopped)return {status:409}
    naming?.abort()
    extracting?.abort()
    recentTurn=undefined
    busy=true
    try{
      if(route==='/release')return await release(data)
      const loading=route==='/load'||route==='/start'
      const switching=loading||typeof data.model==='string'&&data.model.startsWith('ollama:')
      if(switching){
        const state=await memory.snapshot()
        if(loading&&state.rows.some(row=>row.id==='llama'))return {status:412}
        if(data.allowMultiple!==true&&needsConfirmation(state,loading?'llama':data.model))return {status:412}
      }
      if(disconnected.aborted||stopped)return {status:400}
      if(route==='/send'||route==='/temporary')return await answer(data,disconnected,openStream,route==='/temporary')
      if(route==='/start'&&!canLaunch())return {status:400}
      if(route==='/load'&&typeof data.id!=='string')return {status:400}
      return await load(route==='/load'?data.id:undefined,disconnected)
    }finally{busy=false}
  }

  function stop(){
    if(stopped)return
    stopped=true
    shutdown.abort()
    naming?.abort()
    extracting?.abort()
    guest?.close()
    models.stop()
  }
  return {
    share,stop,occupied,title,analyze,foreground,resumeFile,
    guestStatus:()=>guest?.status()||{},revoke:()=>guest?.close(),
    catalog:async()=>{
      const ready=await discover()
      return {models:desktop?await models.options(ready):ready,canLaunch:!!desktop&&canLaunch(),guest:!!guest?.active}
    },
    snapshot:async()=>({...await memory.snapshot(),busy:occupied()})
  }
}
