import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {contextMeter,reserveContext} from './kepos/context-meter.mjs'
import {measured} from './kepos/power.mjs'
import {defaultChatTokens} from './kepos/prompt.mjs'
import {minThinkingTokens} from './kepos/strategy-settings.mjs'
export {defaultChatTokens}

// The server endpoints are fixed. No URL, command or credential comes from a prompt.
const llama='http://127.0.0.1:8080'
const ollama='http://127.0.0.1:11434'

export async function localRequest(path,body,timeout=15000,signal) {
  const expiry=AbortSignal.timeout(timeout)
  const options={redirect:'error',signal:signal?AbortSignal.any([signal,expiry]):expiry}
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

export async function localModel(name,signal,bindModel,vision=false) {
  const tags=await localRequest('/api/tags',null,2500,signal).catch(()=>null)
  signal?.throwIfAborted()
  const row=tags?.models?.find(m=>m.name===name)
  if(!row||!installed([row]).includes(name))throw Error('not_installed')
  bindModel?.('ollama:'+name+':'+(row.digest??''))
  const info=await localRequest('/api/show',{model:name},15000,signal)
  if(info.remote_model||info.remote_host||info.details?.remote_host) throw Error('not_installed')
  if(vision&&!info.capabilities?.includes('vision'))throw Error('vision')
  return info.capabilities?.includes('thinking')?{think:false}:{}
}

export async function ollamaCompletion(body,features,timeout) {
  const {model,messages,temperature,max_tokens,response_format}=body
  const out=await localRequest('/api/chat',{model,messages,stream:false,...features,
    options:{temperature,num_ctx:8192,num_predict:max_tokens},format:response_format?.json_schema.schema},timeout)
  return {choices:[{message:out.message,finish_reason:out.done_reason||'stop'}]}
}

export async function streamChat(id,messages,signal,emit,maxTokens=defaultChatTokens(id),meter,schema,reserve=reserveContext) {
  signal.throwIfAborted()
  const isOllama=id.startsWith('ollama:')
  const thinking=!schema?meter?.thinking:undefined
  let url,body,capacity,window
  if(isOllama) {
    const model=id.slice(7)
    url=ollama+'/api/chat'
    capacity=8192
    window=await reserve(messages,capacity,maxTokens,undefined,signal)
    body={model,messages:window.messages,stream:true,...await localModel(model,signal,meter?.bindModel,!!messages.at(-1)?.images),options:{num_ctx:capacity,num_predict:window.limit}}
    if(thinking&&window.limit>=minThinkingTokens&&'think' in body)body.think=true
    if(schema){body.format=schema;body.options.temperature=0}
    if(meter?.power.threads)body.options.num_thread=meter.power.threads
  } else {
    if(id!=='llama'&&!id.startsWith('llama:')) throw Error('not_installed')
    const model=(await localRequest('/v1/models',null,15000,signal).catch(()=>null))?.data?.[0]?.id
    signal.throwIfAborted()
    if(!model || (id!=='llama' && llamaDescriptor(model).id!==id))throw Error('model_changed')
    meter?.bindModel?.(llamaDescriptor(model).id)
    capacity=(await localRequest('/props',null,15000,signal)).default_generation_settings.n_ctx
    const count=async(prompt)=> (await localRequest('/tokenize',{content:prompt.map(m=>m.content).join('\n')},15000,signal)).tokens.length+16*prompt.length+80
    window=await reserve(messages,capacity,maxTokens,count,signal)
    url=llama+'/v1/chat/completions'
    const enable=!!thinking&&window.limit>=minThinkingTokens
    body={model,messages:window.messages,stream:true,max_tokens:window.limit,chat_template_kwargs:{enable_thinking:enable}}
    if(enable)body.reasoning_format='deepseek'
    if(schema){
      body.response_format={type:'json_schema',json_schema:{name:'kepos_action',strict:true,schema}}
      body.temperature=0
    }
  }
  signal.throwIfAborted()
  const enabled=isOllama?body.think:body.chat_template_kwargs.enable_thinking
  const context=contextMeter(meter?.context,capacity,window.input,window.limit,window.omitted,window.recalled)
  const run=()=>completion(url,body,signal,emit,isOllama,enabled?thinking:undefined,context)
  if(!meter)return run()
  let generation
  const metrics=await measured(meter.power,meter.report,async()=>{
    generation=await run()
    return generation.tokens
  })
  return {...generation,...metrics}
}

async function completion(url,body,signal,emit,isOllama,thinking,context){
  const res=await fetch(url,{method:'POST',redirect:'error',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  if(!res.ok) throw Error('api_'+res.status)
  let pending='',reasoned=false,answered=false,finishReason,prompt,tokens
  function finish(){
    if(reasoned&&!answered)throw Error('thinking_only')
    if(finishReason!=='stop'&&finishReason!=='length')throw Error('generation')
    return {finishReason,usage:context.finish(prompt,tokens),tokens}
  }
  for await(const part of res.body.pipeThrough(new TextDecoderStream())) {
    const lines=(pending+part).split('\n')
    pending=lines.pop()
    for(let line of lines) {
      if(!isOllama&&!line.startsWith('data:')) continue
      line=line.replace(/^data:\s*/,'').trim()
      if(!line) continue
      if(line==='[DONE]') {
        finishReason??='stop'
        return finish()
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
      // OpenAI-compatible servers may put usage on a separate final
      // event after the choice. Keep the explicit reason until [DONE].
      prompt=(isOllama?data.prompt_eval_count:data.usage?.prompt_tokens??data.timings?.prompt_n)??prompt
      tokens=(isOllama?data.eval_count:data.usage?.completion_tokens??data.timings?.predicted_n)??tokens
      if(isOllama&&data.done){
        finishReason=data.done_reason??'stop'
        return finish()
      }
      if(choice?.finish_reason)finishReason=choice.finish_reason
    }
  }
  if(finishReason)return finish()
  throw Error('interrupted')
}
