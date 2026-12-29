import {markerLabels,markerOf} from './markers.mjs'
import {classifyTree,validateDirections} from './directions.mjs'
import {projectCatalog,validateProjects} from './projects.mjs'
import {subtreeIds} from './subtree.mjs'
import {context,path} from '../tree/document.mjs'
import {exportTree,importTree} from './tree-transfer.mjs'
// Conversation operations shared by the owner server and the static browser application.
import {shortTitle,cleanTitle} from '../titles.mjs'
import {replySettings} from './prompt.mjs'
import {prepareReflection,pruneTopics,reflectionLabels,reflectionRequest} from './reflection.mjs'
import {ideaRequest} from './ideas.mjs'
import {temporaryConversation} from './temporary.mjs'
import {isExecution} from './turn-protocol.mjs'
import {excerpt} from './excerpt.mjs'

function text(value,max){
  if(typeof value!=='string'||!value.trim()||value.length>max)throw Error('text')
  return value.trim()
}

// A star is independent of the marker. An edit or a repeated request must
// preserve the moment when the reader first marked this passage.
function setInsight(note,value,stamp=Date.now()){
  if(value===undefined)return
  if(typeof value!=='boolean')throw Error('note')
  if(value){
    note.insight=true
    note.insightAt??=stamp
  }else{
    delete note.insight
    delete note.insightAt
  }
}

function anchor(turns,{at,side,start,quote}){
  if(!turns.some(t=>t.id===at)||!['question','answer'].includes(side)||
    !Number.isInteger(start)||start<0||start>500000)throw Error('anchor')
  return {at,side,start,quote:text(quote,2000)}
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

// Never reparent a fork or interpret an inherited exchange as belonging to
// the branch where the reader happened to open it. Deleting the last pair
// removes the chat only when the confirmation was for that exact outcome.
function pruneTurn(chat,{branch,turn,notes,last},item){
  const matches=chat.turns.filter(t=>t.id===turn)
  if(matches.length!==1||matches[0].branch!==branch)throw Error('stale')
  if(chat.branches.some(b=>b.at===turn))throw Error('anchored')
  const attached=chat.notes.filter(n=>n.at===turn)
  const confirmed=new Set(notes)
  if(notes.length!==attached.length||confirmed.size!==notes.length||
     attached.some(n=>!confirmed.has(n.id))||last!==(chat.turns.length===1&&chat.branches.length===0))
    throw Error('stale')
  if(last)return

  const first=chat.turns.find(t=>t.branch===branch)===matches[0]
  chat.turns=chat.turns.filter(t=>t.id!==turn)
  chat.notes=chat.notes.filter(n=>n.at!==turn)
  pruneTopics(chat,new Set(chat.turns.map(t=>t.id)))
  // Only replace a generated label. Older chat titles of unknown origin
  // and manually renamed branches must survive a change to the first pair.
  const target=item??chat
  if(first&&(target.titleMode==='summary'||target.titleMode==='auto')){
    if(item){
      const next=chat.turns.find(t=>t.branch===branch)
      const origin=chat.turns.find(t=>t.id===item.at)
      item.title=shortTitle(next?.question??item.quote,item.quote,origin?.question)
      item.titleMode='auto'
    }else{
      delete chat.title
      delete chat.titleMode
    }
  }
}

function summary(chat){
  // A crown needs only branch-local counts and the ordinal of each fork.
  // Keep the cached index proportional to the number of branches.
  const counts=new Map(),position=new Map(),insightsByTurn=new Map(),insightsByBranch=new Map()
  for(const item of chat.notes??[])if(item.insight===true)
    insightsByTurn.set(item.at,(insightsByTurn.get(item.at)||0)+1)
  let insights=0
  for(const {id,branch} of chat.turns){
    const stars=insightsByTurn.get(id)
    if(stars){
      insights+=stars
      insightsByBranch.set(branch,(insightsByBranch.get(branch)||0)+stars)
    }
    const n=(counts.get(branch)||0)+1
    counts.set(branch,n)
    position.set(id,n)
  }
  const branches=displayBranches(chat).map(({id,parent,folder,title,originalTitle,at})=>
    Object.freeze({id,parent,folder,title,originalTitle,questions:counts.get(id)||0,forkAt:position.get(at),
      ...(insightsByBranch.has(id)?{insights:insightsByBranch.get(id)}:{})}))
  return Object.freeze({id:chat.id,createdAt:chat.createdAt,
    ...(chat.project?{project:chat.project}:{}),
    ...(insights?{insights}:{}),
    ...(chat.topics?.length?{topicSizes:Object.freeze(chat.topics.map(t=>t.turns.length))}:{}),
    ...(chat.estimatedDate?{estimatedDate:true}:{}),label:chat.title||shortTitle(chat.turns[0].question),
    questions:chat.turns.length,branches:Object.freeze(branches)})
}

// Persist only the projections the navigation UI needs, never message bodies.
export function indexChat(chat){
  return {row:summary(chat),labels:chat.topics?.length?reflectionLabels(chat.topics):undefined,
    directions:chat.directions?{...chat.directions,manual:true}:classifyTree(chat)}
}

export function sessionIndex(entries,projects){
  let folders,projectError
  try{folders=validateProjects(projects)}
  catch{folders=[];projectError=true}
  const valid=new Set(folders.map(p=>p.id))
  // Keep cached summaries immutable even when their folder has gone.
  const visible=entries.map(({row,labels,directions})=>{
    const chat={...row,...(labels?{labels}:{}),directions}
    if(!chat.project||valid.has(chat.project))return chat
    const {project,...rest}=chat
    return rest
  })
  return {chats:visible,projects:folders,projectError}
}

// Only the owner's detailed map asks for note texts. Never include
// annotations in the sidebar, inference prompts or the compact graph.
export function conversationGraph(chat,withThoughts=false){
  const counts=new Map(),manual=new Map()
  for(const {id:noteId,at,parent,text,side,quote,start,marker,insight} of chat.notes){
    counts.set(at,(counts.get(at)||0)+1)
    // A starred reply is a moment of its own at the original quote.
    if(!withThoughts||(parent&&insight!==true))continue
    if(!manual.has(at))manual.set(at,[])
    manual.get(at).push({kind:'note',noteId,text,side,quote,start,marker:markerOf({marker,text,quote}),
      ...(insight===true?{insight:true}:{})})
  }
  return {
    ...(withThoughts&&chat.topics?{topics:chat.topics}:{}),
    title:chat.title||shortTitle(chat.turns[0].question),
    turns:chat.turns.map(({id,branch,question,answer,ideas,execution})=>{
      const turn={id,branch,question,preview:answer.length>320?excerpt(answer,320)+'…':answer,notes:counts.get(id)||0}
      if(isExecution(execution))turn.execution=execution
      if(!withThoughts)return turn
      const extracted=Array.isArray(ideas)?ideas.map(({text,start,quote})=>({kind:'model',side:'answer',text,start,quote})):[]
      const annotations=manual.get(id)??[]
      const insights=annotations.filter(n=>n.insight).length
      return {...turn,...(insights?{insights}:{}),analyzed:Array.isArray(ideas),ideas:[...annotations,...extracted]}
    }),
    branches:displayBranches(chat).map(({id,at,title,quote,side,start})=>({id,at,title,quote,side,start}))
  }
}

/** @param {readonly number[]} [optionalPathIndices] */
export function conversationView(chat,branch='root',optionalPathIndices=undefined){
  const selected=path(chat,branch)
  // Foreign indices never grant access to another turn or its annotations.
  // Check the entire path, including order and completeness, against this snapshot.
  if(optionalPathIndices!==undefined){
    if(!Array.isArray(optionalPathIndices)||optionalPathIndices.length!==selected.length)throw Error('branch')
    for(const [i,turn] of selected.entries()){
      const index=optionalPathIndices[i]
      if(!Number.isInteger(index)||index<0||index>=chat.turns.length||chat.turns[index]!==turn)throw Error('branch')
    }
  }
  const turns=selected.map(turn=>{
    // Older local JSON can include extension fields. Only expose a
    // well-formed status to readers, just as on the graph.
    if(turn.execution===undefined||isExecution(turn.execution))return turn
    const {execution,...row}=turn
    return row
  })
  const visible=new Set(turns.map(t=>t.id))
  const notes=chat.notes.filter(n=>visible.has(n.at))
  return {...chat,branches:displayBranches(chat),turns,notes,branch}
}

export function conversations({load,save,saveEdit=undefined,prepareAppend=undefined,remove,list:scan,projects:storage=undefined},randomUUID){
  const projects=projectCatalog(storage,randomUUID,load,save,saveEdit)
  // Use one projection for both clients. The legacy list stays count-only.
  const index=()=>scan(indexChat)
  const list=()=>index().map(entry=>entry.row)
  function sessions(){
    const entries=index()
    let folders
    try{folders=projects.read()}
    catch{folders=null}
    return sessionIndex(entries,folders)
  }
  function graph(id,withThoughts=false){
    return conversationGraph(load(id),withThoughts)
  }
  function edit(route,data){
    const {id,branch='root',parent='',note}=data
    if(route==='/delete-turn'&&(data.confirm!==true||typeof id!=='string'||!id||
       typeof data.branch!=='string'||!data.branch||typeof data.turn!=='string'||!data.turn||
       typeof data.last!=='boolean'||!Array.isArray(data.notes)||data.notes.some(n=>typeof n!=='string'||!n)||
       Object.keys(data).some(k=>!['id','branch','turn','confirm','notes','last'].includes(k))))throw Error('action')
    const chat=load(id)
    if(route==='/read')return conversationView(chat,branch)
    const turns=path(chat,branch)
    const item=chat.branches.find(b=>b.id===branch)
    let target=branch
    let change
    const updated=Date.now()
    // Keep the immediate view for the UI. Native storage independently
    // resolves the same operation against the locked, unfiltered tree.
    const tree=operation=>({type:'tree',branch,operation})
    if(route==='/directions'){
      if(data.value===null)delete chat.directions
      else chat.directions=validateDirections(data.value)
      if(saveEdit)saveEdit(chat,chat.directions?{type:'directions',branch,...chat.directions}:{type:'reset_directions',branch},updated)
      else save(chat)
      return {}
    }
    if(route==='/delete-turn'){
      pruneTurn(chat,data,item)
      change=tree({type:'remove_turn',turn:data.turn,notes:data.notes,last:data.last,confirm:true})
      if(data.last){
        if(saveEdit)saveEdit(chat,change,updated)
        else remove(id)
        return {deleted:true}
      }
    }else if(route==='/rename'){
      const entry=item??chat
      entry.title=text(data.title,100)
      entry.titleMode='manual'
      change={type:'rename',branch,title:entry.title}
    }else if(route==='/branch'){
      if(chat.branches.length>=200)throw Error('context')
      const a=anchor(turns,data)
      target=randomUUID()
      const origin=turns.find(t=>t.id===a.at)
      const title=data.title?text(data.title,100):shortTitle(
        data.question===undefined?a.quote:text(data.question,8000),a.quote,origin.question)
      // The selected turn owns the context. A fork of an inherited turn
      // belongs under the open branch in the sidebar, even in this case.
      const fork={...a,id:target,parent:origin.branch,title,titleMode:data.title?'manual':'auto'}
      if(data.variant!==undefined){
        if(data.variant!==true||a.side!=='answer'||origin.branch!==branch||
           turns.at(-1)!==origin||!data.question)throw Error('stale')
        fork.variant=true
      }
      if(origin.branch!==branch)fork.folder=branch
      chat.branches.push(fork)
      change=tree({type:'fork',id:target,anchor:a,title:data.title?title:undefined,
        question:data.question,variant:fork.variant})
    }else if(route==='/note'&&data.insight!==undefined&&data.text===undefined){
      // Star changes never overwrite the comment, underline, or colour from another tab.
      const existing=conversationView(chat,branch).notes.find(n=>n.id===note)
      if(!existing||data.underline!==undefined)throw Error('note')
      setInsight(existing,data.insight,updated)
      change={type:'insight',branch,note,enabled:data.insight}
    }else if(route==='/note'&&data.underline!==undefined){
      // Change only the presentation. Text and replies may have been edited in another tab.
      const existing=conversationView(chat,branch).notes.find(n=>n.id===note)
      if(!existing||existing.parent||markerOf(existing)==='note'||typeof data.underline!=='boolean')throw Error('note')
      if(data.underline)delete existing.underline
      else existing.underline=false
      change=tree({type:'underline',note,enabled:data.underline})
    }else if(route==='/note'){
      const content=text(data.text,4000)
      const {marker,insight}=data
      if(marker!==undefined&&(typeof marker!=='string'||!Object.hasOwn(markerLabels,marker)))throw Error('marker')
      if(note){
        const existing=conversationView(chat,branch).notes.find(n=>n.id===note)
        if(!existing)throw Error('note')
        existing.marker=marker??markerOf(existing)
        existing.text=content
        setInsight(existing,insight,updated)
        change=tree({type:'update_note',note,text:content,marker,insight})
      }else{
        if(chat.notes.length>=1000)throw Error('context')
        const a=anchor(turns,data)
        if(parent&&!chat.notes.some(n=>n.id===parent&&n.at===a.at&&n.side===a.side&&n.start===a.start&&n.quote===a.quote))throw Error('parent')
        const entry={...a,id:randomUUID(),parent,text:content,marker:marker??'note'}
        setInsight(entry,insight,updated)
        chat.notes.push(entry)
        change=tree({type:'add_note',id:entry.id,parent,anchor:a,text:content,marker,insight})
      }
    }else if(route==='/delete'&&data.confirm===true){
      // A misrouted single-pair request must never erase a chat or branch.
      if('turn' in data||'notes' in data||'last' in data)throw Error('action')
      // An invalid note identifier must never fall through to branch/chat deletion.
      if(note!==undefined&&(typeof note!=='string'||!note))throw Error('note')
      // Never turn a stale branch confirmation into a whole chat deletion.
      if(data.cut!==undefined&&(!item||note))throw Error('branch')
      if(note){
        if(!conversationView(chat,branch).notes.some(n=>n.id===note))throw Error('note')
        const removed=subtreeIds(chat.notes,note)
        chat.notes=chat.notes.filter(n=>!removed.has(n.id))
        change=tree({type:'remove_note',note,confirm:true})
      }else if(item){
        target=item.folder??item.parent
        const removed=subtreeIds(chat.branches,branch)
        const affected=chat.turns.filter(t=>removed.has(t.branch))
        const ids=new Set(affected.map(t=>t.id))
        const attached=chat.notes.filter(n=>ids.has(n.at))
        if(data.cut!==undefined){
          const {branches,questions,snapshot}=data.cut
          if(!Array.isArray(branches)||branches.length!==removed.size||
             new Set(branches).size!==removed.size||branches.some(key=>!removed.has(key))||
             questions!==affected.length)throw Error('stale')
          if(snapshot!==undefined){
            const counts=new Map()
            for(const n of attached)counts.set(n.at,(counts.get(n.at)??0)+1)
            if(!Array.isArray(snapshot)||snapshot.length!==affected.length||
              affected.some((t,i)=>snapshot[i]?.id!==t.id||snapshot[i]?.notes!==(counts.get(t.id)??0)))throw Error('stale')
          }
        }
        change=tree({type:'cut',branches:[...removed],turns:[...ids],notes:attached.map(n=>n.id),confirm:true})
        chat.branches=chat.branches.filter(b=>!removed.has(b.id))
        const kept=new Set(['root',...chat.branches.map(b=>b.id)])
        chat.turns=chat.turns.filter(t=>kept.has(t.branch))
        const visible=new Set(chat.turns.map(t=>t.id))
        chat.notes=chat.notes.filter(n=>visible.has(n.at))
        pruneTopics(chat,visible)
      }else{
        remove(id)
        return {deleted:true}
      }
    }else throw Error('action')
    if(change&&saveEdit)saveEdit(chat,change,updated)
    else save(chat)
    return conversationView(chat,target)
  }
  /** @param {{id?:string,branch?:string,project?:string,model:string,question:string,replyThinking?:boolean,replyLength?:import('./prompt.mjs').ReplyLength}} data */
  function prepareTurn({id,branch='root',project,model,question,replyLength,replyThinking},projection=undefined){
    // The local reader can supply a sparse prompt through this separate
    // argument. Never take it from a request or use it for a document write.
    const chat=id?(projection??load(id)):{id:randomUUID(),createdAt:Date.now(),turns:[],branches:[],notes:[]}
    if(id&&chat.id!==id)throw Error('stale')
    if(!id&&project!==undefined){
      projects.requireProject(project)
      chat.project=project
    }
    const turns=path(chat,branch)
    if(chat.turns.length>=200)throw Error('context')
    const {system,maxTokens}=replySettings(question,replyLength)
    const previous=turns.at(-1)?.branch===branch?turns.at(-1):undefined
    // Keep the destination independent of the snapshot exposed to prompt adapters.
    const destinationId=chat.id,expected=turns.map(t=>t.id)
    const create=id?undefined:{created_at:chat.createdAt,project:chat.project}
    return {snapshot:{chat,branch,question,system,turns},maxTokens,previous,destination:{id:destinationId,branch},finish(answer,energy,execution=undefined){
      // Check the original path under the final write lock. Native storage
      // can do this without pulling all earlier answers back into the host.
      const next=randomUUID()
      let append=prepareAppend?.({id:destinationId,branch,path:expected,turn:next,create},question)
      if(!append){
        const latest=id?load(id):chat
        const current=path(latest,branch)
        if(latest.id!==destinationId||current.length!==expected.length||
           current.some((t,i)=>t.id!==expected[i])||latest.turns.length>=200)
          throw Error('stale')
        append=turn=>{
          latest.turns.push(turn)
          save(latest)
        }
      }
      // A local action can publish its checked file only after the stale-turn guard.
      if(typeof answer==='function')answer=answer({id:destinationId,branch})
      // Publication itself can fail. The server supplies the actual outcome
      // afterwards, never the caller's requested mode, file handle or strategy.
      if(typeof execution==='function')execution=execution()
      if(execution!==undefined&&!isExecution(execution))throw Error('execution')
      const turn={id:next,branch,model,question,answer}
      if(typeof replyThinking==='boolean')turn.replyThinking=replyThinking
      if(energy)turn.energy=energy
      if(execution)turn.execution={...execution}
      append(turn)
      return {id:destinationId,turn:turn.id,...(energy?{energy}:{}),...(execution?{execution:turn.execution}:{})}
    }}
  }
  function begin(data){
    const {snapshot:{chat,branch,question,system},...job}=prepareTurn(data)
    return {...job,messages:[{role:'system',content:system},...context(chat,branch,question)]}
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
        entry.target.titleMode='summary'
        save(latest)
        return title
      }}
  }
  return {list,sessions,project:projects.change,edit,prepareTurn,begin,titleRequest,graph,
    saveTemporary:turns=>{
      const chat=temporaryConversation(turns,randomUUID)
      save(chat)
      return {id:chat.id,branch:'root'}
    },
    exportTree:(id,view)=>exportTree(load(id),view),
    importTree:input=>{
      const chat=importTree(input,randomUUID)
      chat.createdAt=Date.now()
      save(chat)
      return {id:chat.id,branch:'root'}
    },
    reflectionRequest:data=>reflectionRequest(load,save,data),
    prepareReflection:data=>prepareReflection(load,save,data),
    ideaRequest:data=>ideaRequest(load,save,data)}
}
