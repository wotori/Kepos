// One file per conversation, including all branches and private annotations.
import {randomUUID} from 'node:crypto'
import {lstatSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {shortTitle,cleanTitle} from './titles.mjs'

const limit=4*1024*1024
const valid=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id)
function text(value,max){
  if(typeof value!=='string'||!value.trim()||value.length>max)throw Error('text')
  return value.trim()
}

export function prompt(question){
  let system='Ты собеседник в Kepos без доступа к инструментам. Отвечай по существу на языке пользователя.'
  if(/график[ауе]?\s+(?:функц|y\s*=|f\s*\(|[a-z]{1,5}\()|(?:постро|нарису|покаж|вывед|начерт)\S*\s+(?:\S+\s+){0,3}график|(?:plot|graph)\s+(?:the |a )?(?:function|[a-z]\s*[=(])/i.test(question))
    system+=' Для запрошенного графика функции одной переменной дай блок кода plot с одной строкой выражения. Допустимы x, pi, e, числа, + - * / ^, скобки, sin, cos, tan, ln, exp, sqrt и abs.'
  if(/(?:нарису|покаж|состав|постро|сдела|созда|изобраз)\S*\s+(?:\S+\s+){0,3}(?:диаграмм|(?:блок[- ])?схем)|(?:draw|show|create)\b.{0,50}(?:diagram|flowchart)|\bmermaid\b/i.test(question))
    system+=' Если пользователь просит диаграмму, оформи её в блоке кода mermaid без ссылок, HTML и настроек.'
  if(/формул|математ|уравнен|интеграл|производн|latex|\\\[/.test(question.toLowerCase()))
    system+=' Формулы оформляй в LaTeX внутри \\( ... \\) или \\[ ... \\].'
  return system
}

function path(chat,branch){
  const chain=[]
  while(branch!=='root'){
    const node=chat.branches.find(b=>b.id===branch)
    if(!node||chain.includes(node))throw Error('branch')
    chain.unshift(node)
    branch=node.parent
  }
  let turns=chat.turns.filter(t=>t.branch==='root')
  for(const b of chain){
    const index=turns.findIndex(t=>t.id===b.at)
    if(index<0)throw Error('anchor')
    turns=turns.slice(0,index+1).concat(chat.turns.filter(t=>t.branch===b.id))
  }
  return turns
}

function anchor(turns,{at,side,start,quote}){
  if(!turns.some(t=>t.id===at)||!['question','answer'].includes(side)||
    !Number.isInteger(start)||start<0||start>500000)throw Error('anchor')
  return {at,side,start,quote:text(quote,2000)}
}

function prune(rows,id){
  // New descendants are appended after their parents.
  const removed=new Set([id])
  for(const row of rows)if(removed.has(row.parent))removed.add(row.id)
  return rows.filter(row=>!removed.has(row.id))
}

// Older versions copied a quote or an entire follow-up into the title field.
// Shorten those for display only. Explicit names and the original file survive.
function displayBranches(chat){
  const turns=new Map(chat.turns.map(t=>[t.id,t]))
  return chat.branches.map(b=>{
    if(b.titleMode)return b
    const copied=b.title===b.quote.slice(0,60)
    if(!copied&&!(b.title.split(/\s+/).length>3&&
       /(\?$|^(?:а )?(?:как|какие|чем|почему|зачем|что|how|what|why) )/iu.test(b.title)))return b
    const question=copied?chat.turns.find(t=>t.branch===b.id)?.question||b.quote:b.title
    return {...b,title:shortTitle(question,b.quote,turns.get(b.at)?.question),originalTitle:b.title}
  })
}

export function history(dir){
  const file=id=>join(dir,id+'.json')
  function load(id){
    if(!valid(id))throw Error('id')
    const stat=lstatSync(file(id))
    if(!stat.isFile()||stat.size>limit)throw Error('invalid')
    const chat=JSON.parse(readFileSync(file(id),'utf8'))
    if(chat.id!==id||!Array.isArray(chat.turns))throw Error('invalid')
    chat.branches??=[]
    chat.notes??=[]
    chat.turns.forEach((t,i)=>{t.id??='t'+i;t.branch??='root'})
    return chat
  }
  function save(chat){
    const json=JSON.stringify(chat)
    if(Buffer.byteLength(json)>limit)throw Error('context')
    const tmp=join(dir,'.'+randomUUID()+'.tmp')
    try{
      writeFileSync(tmp,json,{flag:'wx',mode:0o600})
      renameSync(tmp,file(chat.id))
    }finally{if(lstatSync(tmp,{throwIfNoEntry:false}))unlinkSync(tmp)}
  }
  function list(){
    return readdirSync(dir).filter(n=>n.endsWith('.json')&&valid(n.slice(0,-5)))
      .map(n=>({id:n.slice(0,-5),time:lstatSync(join(dir,n),{throwIfNoEntry:false})?.mtimeMs||0}))
      .sort((a,b)=>b.time-a.time).flatMap(({id})=>{
        try{
          const chat=load(id)
          const branches=displayBranches(chat).map(({id,parent,title,originalTitle})=>({id,parent,title,originalTitle}))
          return [{id,label:chat.title||shortTitle(chat.turns[0].question),branches}]
        }catch{return []}
      })
  }
  function view(chat,branch){
    const turns=path(chat,branch)
    const notes=chat.notes.filter(n=>turns.some(t=>t.id===n.at))
    return {...chat,branches:displayBranches(chat),turns,notes,branch}
  }
  function edit(route,data){
    const {id,branch='root',parent='',note}=data
    const chat=load(id)
    const turns=path(chat,branch)
    if(route==='/read')return view(chat,branch)
    const item=chat.branches.find(b=>b.id===branch)
    let target=branch
    if(route==='/rename'){
      const title=text(data.title,100)
      if(item){item.title=title;item.titleMode='manual'}
      else chat.title=title
    }else if(route==='/branch'){
      if(chat.branches.length>=200)throw Error('context')
      const a=anchor(turns,data)
      target=randomUUID()
      const origin=turns.find(t=>t.id===a.at)
      const title=data.title?text(data.title,100):shortTitle(
        data.question===undefined?a.quote:text(data.question,8000),a.quote,origin.question)
      chat.branches.push({...a,id:target,parent:origin.branch,title,titleMode:data.title?'manual':'auto'})
    }else if(route==='/note'){
      const content=text(data.text,4000)
      if(note){
        const existing=view(chat,branch).notes.find(n=>n.id===note)
        if(!existing)throw Error('note')
        existing.text=content
      }else{
        if(chat.notes.length>=1000)throw Error('context')
        const a=anchor(turns,data)
        if(parent&&!chat.notes.some(n=>n.id===parent&&n.at===a.at&&n.side===a.side&&n.start===a.start&&n.quote===a.quote))throw Error('parent')
        chat.notes.push({...a,id:randomUUID(),parent,text:content})
      }
    }else if(route==='/delete'&&data.confirm===true){
      if(note){
        if(!view(chat,branch).notes.some(n=>n.id===note))throw Error('note')
        chat.notes=prune(chat.notes,note)
      }else if(item){
        target=item.parent
        chat.branches=prune(chat.branches,branch)
        const kept=new Set(['root',...chat.branches.map(b=>b.id)])
        chat.turns=chat.turns.filter(t=>kept.has(t.branch))
        chat.notes=chat.notes.filter(n=>chat.turns.some(t=>t.id===n.at))
      }else{
        unlinkSync(file(id))
        return {deleted:true}
      }
    }else throw Error('action')
    save(chat)
    return view(chat,target)
  }
  function begin({id,branch='root',model,question}){
    const chat=id?load(id):{id:randomUUID(),turns:[],branches:[],notes:[]}
    const turns=path(chat,branch)
    if(chat.turns.length>=200)throw Error('context')
    const messages=[{role:'system',content:prompt(question)}]
    function user(content,branch,first){
      const b=first&&chat.branches.find(b=>b.id===branch)
      return {role:'user',content:b?'Цитата из беседы для уточнения: «'+b.quote+'»\n\n'+content:content}
    }
    for(const t of turns.slice(-12))
      messages.push(user(t.question,t.branch,turns.find(x=>x.branch===t.branch)===t),{role:'assistant',content:t.answer})
    messages.push(user(question,branch,!turns.some(t=>t.branch===branch)))
    return {messages,finish(answer){
      // Re-read after streaming: keep concurrent notes/renames and never revive a deleted thread.
      const latest=id?load(id):chat
      if(path(latest,branch).at(-1)?.id!==turns.at(-1)?.id||latest.turns.length>=200)throw Error('stale')
      const turn={id:randomUUID(),branch,model,question,answer}
      latest.turns.push(turn)
      save(latest)
      return {id:latest.id,turn:turn.id}
    }}
  }
  function titleRequest({id,branch='root',turn}){
    function pending(chat){
      const target=branch==='root'?chat:chat.branches.find(b=>b.id===branch)
      if(!target||(branch==='root'?target.title:target.titleMode!=='auto'))return
      const first=chat.turns.find(t=>t.branch===branch)
      if(first&&first.id===turn)return {first,target}
    }
    const request=pending(load(id))
    if(!request)return
    const {first,target}=request
    return {model:first.model,question:first.question,answer:first.answer,quote:target.quote||'',
      apply(raw){
        const title=cleanTitle(raw)
        if(!title)return
        // A rename, deletion or new note can race the short background request.
        const latest=load(id),entry=pending(latest)
        if(!entry)return
        entry.target.title=title
        if(branch!=='root')entry.target.titleMode='summary'
        save(latest)
        return title
      }}
  }
  return {list,edit,begin,titleRequest}
}
