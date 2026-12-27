// Local persistence only. The sidebar index contains summaries, never bodies or notes.
import {randomUUID} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

const limit=4*1024*1024
const valid=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id)

export function conversationFiles(dir){
  const index=new Map()
  function file(id){
    if(!valid(id))throw Error('id')
    return join(dir,id+'.json')
  }
  function load(id){
    const fd=openSync(file(id),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const stat=fstatSync(fd)
      if(!stat.isFile()||stat.size>limit)throw Error('invalid')
      const chat=JSON.parse(readFileSync(fd,'utf8'))
      if(chat.id!==id||!Array.isArray(chat.turns)||!chat.turns.length)throw Error('invalid')
      // Atomic replacements lose the original birth time. Keep the last known
      // date as an estimate, pinned only on the next ordinary save.
      if(!Number.isFinite(chat.createdAt)||!Number.isFinite(new Date(chat.createdAt).getTime())){
        chat.createdAt=Math.floor(stat.mtimeMs)
        chat.estimatedDate=true
      }
      chat.branches??=[]
      chat.notes??=[]
      if(!Array.isArray(chat.branches)||!Array.isArray(chat.notes))throw Error('invalid')
      chat.turns.forEach((turn,i)=>{
        if(typeof turn.question!=='string'||typeof turn.answer!=='string')throw Error('invalid')
        turn.id??='t'+i
        turn.branch??='root'
      })
      return chat
    }finally{closeSync(fd)}
  }
  function write(path,value){
    const json=JSON.stringify(value)
    if(Buffer.byteLength(json)>limit)throw Error('context')
    const tmp=join(dir,'.'+randomUUID()+'.tmp')
    try{
      writeFileSync(tmp,json,{flag:'wx',mode:0o600})
      renameSync(tmp,path)
    }finally{if(lstatSync(tmp,{throwIfNoEntry:false}))unlinkSync(tmp)}
  }
  function save(chat){
    write(file(chat.id),chat)
    index.delete(chat.id)
  }
  const catalog=join(dir,'projects')
  const projects={
    read(){
      if(!lstatSync(catalog,{throwIfNoEntry:false}))return []
      const fd=openSync(catalog,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try{
        const stat=fstatSync(fd)
        if(!stat.isFile()||stat.size>limit)throw Error('projects')
        return JSON.parse(readFileSync(fd,'utf8'))
      }finally{closeSync(fd)}
    },
    write(rows){write(catalog,rows)}
  }
  function remove(id){
    unlinkSync(file(id))
    index.delete(id)
  }
  function list(summarize){
    // Other Kepos processes can replace a file between calls, even with the
    // same size and modification time. Revalidate every key, including inode.
    const seen=new Set(),rows=[]
    for(const name of readdirSync(dir)){
      const id=name.slice(0,-5)
      if(!name.endsWith('.json')||!valid(id))continue
      try{
        const stat=lstatSync(file(id),{throwIfNoEntry:false})
        if(!stat?.isFile()||stat.size>limit)continue
        const fingerprint=[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join('/')
        let entry=index.get(id)
        if(entry?.fingerprint!==fingerprint){
          entry={fingerprint,time:stat.mtimeMs,summary:summarize(load(id))}
          index.set(id,entry)
        }
        rows.push(entry)
        seen.add(id)
      }catch{ /* A corrupt or concurrently removed file must not hide other chats. */ }
    }
    for(const id of index.keys())if(!seen.has(id))index.delete(id)
    return rows.sort((a,b)=>b.time-a.time).map(entry=>entry.summary)
  }
  return {load,save,remove,list,projects}
}
