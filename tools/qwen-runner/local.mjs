import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {contextMeter,estimatePrompt} from './kepos/context-meter.mjs'
import {measured} from './kepos/power.mjs'
import {defaultChatTokens} from './kepos/prompt.mjs'
import {minThinkingTokens} from './kepos/strategy-settings.mjs'
export {defaultChatTokens}

// The server endpoints are fixed. No URL, command or credential comes from a prompt.
const llama='http://127.0.0.1:8080'
const ollama='http://127.0.0.1:11434'

export async function localRequest(path,body,timeout=15000) {
  const options={redirect:'error',signal:AbortSignal.timeout(timeout)}
  if(body) Object.assign(options,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  const res=await fetch((path.startsWith('/api/')?ollama:llama)+path,options)
  if(!res.ok) throw Error('api_'+res.status)
  return res.json()
}

export function installed(rows) {
  return rows.filter(m=>typeof m.name==='string'&&/^[\w./:-]{1,160}$/.test(m.name)&&
    !/cloud/i.test(m.name)&&!m.remote_host&&!m.remote_model&&m.size>0&&
    (!m.capabilities||m.capabilities.includes('completion'))).map(m=>m.name)
}

// The port is not a model identity. Bind new requests to the advertised server
// model. Old saved turns can still have the legacy "llama" identifier.
export function llamaDescriptor(raw) {
  const alias = /^kepos-([a-f0-9]{24})-(.+)$/.exec(raw)
  const name = (alias?.[2] || basename(raw).replace(/(?:-\d+-of-\d+)?\.gguf$/i,''))
    .replace(/[\x00-\x1f\x7f]/g,'').slice(0,125)
  const key = createHash('sha256').update(raw).digest('hex').slice(0,24)
  return {id:'llama:'+key+':'+name,name:'llama.cpp · '+name,...(alias?{file:alias[1]}:{})}
}

export async function available() {
  const [list,tags]=await Promise.all([
    localRequest('/v1/models',null,2500).catch(()=>null),
    localRequest('/api/tags',null,2500).catch(()=>null)
  ])
  return [
    ...(list?.data||[]).slice(0,1).filter(m=>typeof m?.id==='string').map(m=>llamaDescriptor(m.id)),
    ...installed(tags?.models||[]).map(name=>({id:'ollama:'+name,name:'Ollama · '+name}))
  ]
}

export async function localModel(name) {
  if(!(await available()).some(m=>m.id==='ollama:'+name)) throw Error('not_installed')
  const info=await localRequest('/api/show',{model:name})
  if(info.remote_model||info.remote_host||info.details?.remote_host) throw Error('not_installed')
  return info.capabilities?.includes('thinking')?{think:false}:{}
}

export async function ollamaCompletion(body,features,timeout) {
  const {model,messages,temperature,max_tokens,response_format}=body
  const out=await localRequest('/api/chat',{model,messages,stream:false,...features,
    options:{temperature,num_ctx:8192,num_predict:max_tokens},format:response_format?.json_schema.schema},timeout)
  return {choices:[{message:out.message,finish_reason:out.done_reason||'stop'}]}
}

export async function streamChat(id,messages,signal,emit,maxTokens=defaultChatTokens(id),meter,schema) {
  signal.throwIfAborted()
  const isOllama=id.startsWith('ollama:')
  const thinking=!schema&&maxTokens>=minThinkingTokens?meter?.thinking:undefined
  let url,body,capacity,input
  const originalCount=messages.length
  messages=messages.slice()
  if(isOllama) {
    const model=id.slice(7)
    url=ollama+'/api/chat'
    capacity=8192
    input=estimatePrompt(messages)
    // Keep the task itself intact. Evict old chat pairs before a file draft
    // instead of letting the backend silently truncate its instructions.
    if(schema?.properties?.source){
      while(messages.length>=4 && input+maxTokens>capacity){
        messages.splice(1,2)
        input=estimatePrompt(messages)
      }
      if(capacity-input<160)throw Error('context')
      maxTokens=Math.min(maxTokens,capacity-input)
    }
    body={model,messages,stream:true,...await localModel(model),options:{num_ctx:capacity,num_predict:maxTokens}}
    if(thinking&&'think' in body)body.think=true
    if(schema){body.format=schema;body.options.temperature=0}
    if(meter?.power.threads)body.options.num_thread=meter.power.threads
  } else {
    if(id!=='llama'&&!id.startsWith('llama:')) throw Error('not_installed')
    const model=(await localRequest('/v1/models').catch(()=>null))?.data?.[0]?.id
    if(!model || (id!=='llama' && llamaDescriptor(model).id!==id))throw Error('model_changed')
    const ctx=(await localRequest('/props')).default_generation_settings.n_ctx
    const count=async()=> (await localRequest('/tokenize',{content:messages.map(m=>m.content).join('\n')})).tokens.length+16*messages.length+80
    capacity=ctx
    let room=ctx-await count()
    while(room<(schema?.properties?.source?maxTokens:Math.min(1200,ctx/3))&&messages.length>=4) {
      messages.splice(1,2)
      room=ctx-await count()
    }
    input=ctx-room
    if(!Number.isSafeInteger(room)||room<160) throw Error('context')
    url=llama+'/v1/chat/completions'
    const enable=!!thinking&&room>=minThinkingTokens
    body={model,messages,stream:true,max_tokens:Math.min(room,maxTokens),chat_template_kwargs:{enable_thinking:enable}}
    if(enable)body.reasoning_format='deepseek'
    if(schema){
      body.response_format={type:'json_schema',json_schema:{name:'kepos_action',strict:true,schema}}
      body.temperature=0
    }
  }
  const enabled=isOllama?body.think:body.chat_template_kwargs.enable_thinking
  const context=contextMeter(meter?.context,capacity,input,isOllama?body.options.num_predict:body.max_tokens,
    (originalCount-messages.length)/2)
  const run=()=>completion(url,body,signal,emit,isOllama,enabled?thinking:undefined,context)
  if(meter)return measured(meter.power,meter.report,run)
  await run()
}

async function completion(url,body,signal,emit,isOllama,thinking,context){
  const res=await fetch(url,{method:'POST',redirect:'error',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  if(!res.ok) throw Error('api_'+res.status)
  let pending='',reasoned=false,answered=false
  for await(const part of res.body.pipeThrough(new TextDecoderStream())) {
    const lines=(pending+part).split('\n')
    pending=lines.pop()
    for(let line of lines) {
      if(!isOllama&&!line.startsWith('data:')) continue
      line=line.replace(/^data:\s*/,'').trim()
      if(!line) continue
      if(line==='[DONE]') {
        context?.finish()
        if(reasoned&&!answered)throw Error('thinking_only')
        return
      }
      const data=JSON.parse(line)
      if(data.error) throw Error(data.error.message==='Compute error.'?'compute':'generation')
      const choice=data.choices?.[0]
      const delta=isOllama?data.message:choice?.delta
      const thought=isOllama?delta?.thinking:delta?.reasoning_content??delta?.reasoning
      if(typeof thought==='string'&&thought)context?.add(thought)
      if(thinking&&typeof thought==='string'&&thought){
        reasoned=true
        thinking(thought)
      }
      const text=delta?.content
      if(text){
        if(text.trim())answered=true
        context?.add(text)
        emit(text)
      }
      if(data.done||choice?.finish_reason) {
        if(reasoned&&!answered)throw Error('thinking_only')
        if((data.done_reason||choice?.finish_reason)==='length') emit('\n\n[Достигнут лимит ответа]')
        const tokens=isOllama?data.eval_count:data.timings?.predicted_n??data.usage?.completion_tokens
        context?.finish(isOllama?data.prompt_eval_count:data.usage?.prompt_tokens,tokens)
        return tokens
      }
    }
  }
  throw Error('interrupted')
}
