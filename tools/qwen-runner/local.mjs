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
