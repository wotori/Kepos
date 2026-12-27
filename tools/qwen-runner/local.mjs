import {measured} from './kepos/power.mjs'
import {defaultChatTokens} from './kepos/prompt.mjs'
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

export async function available() {
  const [list,tags]=await Promise.all([
    localRequest('/v1/models',null,2500).catch(()=>null),
    localRequest('/api/tags',null,2500).catch(()=>null)
  ])
  return [
    ...(list?.data||[]).slice(0,1).map(m=>({id:'llama',name:'llama.cpp · '+m.id.replace(/-\d{5}-of-\d{5}\.gguf$/i,'')})),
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

export async function streamChat(id,messages,signal,emit,maxTokens=defaultChatTokens(id),meter) {
  signal.throwIfAborted()
  const isOllama=id.startsWith('ollama:')
  let url,body
  if(isOllama) {
    const model=id.slice(7)
    url=ollama+'/api/chat'
    body={model,messages,stream:true,...await localModel(model),options:{num_ctx:8192,num_predict:maxTokens}}
    if(meter?.power.threads)body.options.num_thread=meter.power.threads
  } else {
    if(id!=='llama') throw Error('not_installed')
    const model=(await localRequest('/v1/models')).data[0].id
    const ctx=(await localRequest('/props')).default_generation_settings.n_ctx
    const count=async()=> (await localRequest('/tokenize',{content:messages.map(m=>m.content).join('\n')})).tokens.length+16*messages.length+80
    let room=ctx-await count()
    while(room<Math.min(1200,ctx/3)&&messages.length>2) {
      messages.splice(1,2)
      room=ctx-await count()
    }
    if(!Number.isSafeInteger(room)||room<160) throw Error('context')
    url=llama+'/v1/chat/completions'
    body={model,messages,stream:true,max_tokens:Math.min(room,maxTokens),chat_template_kwargs:{enable_thinking:false}}
  }
  const run=()=>completion(url,body,signal,emit,isOllama)
  if(meter)return measured(meter.power,meter.report,run)
  await run()
}

async function completion(url,body,signal,emit,isOllama){
  const res=await fetch(url,{method:'POST',redirect:'error',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  if(!res.ok) throw Error('api_'+res.status)
  let pending=''
  for await(const part of res.body.pipeThrough(new TextDecoderStream())) {
    const lines=(pending+part).split('\n')
    pending=lines.pop()
    for(let line of lines) {
      if(!isOllama&&!line.startsWith('data:')) continue
      line=line.replace(/^data:\s*/,'').trim()
      if(!line) continue
      if(line==='[DONE]') return
      const data=JSON.parse(line)
      if(data.error) throw Error(data.error.message==='Compute error.'?'compute':'generation')
      const choice=data.choices?.[0]
      const text=isOllama?data.message?.content:choice?.delta?.content
      if(text) emit(text)
      if(data.done||choice?.finish_reason) {
        if((data.done_reason||choice?.finish_reason)==='length') emit('\n\n[Достигнут лимит ответа]')
        return isOllama?data.eval_count:data.timings?.predicted_n??data.usage?.completion_tokens
      }
    }
  }
  throw Error('interrupted')
}
