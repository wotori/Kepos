// Synthetic data only. Compare two SQLite readers after one external edit.
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {sqliteRepository} from './sqlite.mjs'
import {history} from '../history.mjs'

const dir=mkdtempSync(join(tmpdir(),'kepos-benchmark-'))
try{
  const cached=history(dir),external=history(dir),db=sqliteRepository(dir)
  const turns=Array.from({length:20},(_,i)=>({id:'t'+i,branch:'root',model:'llama',
    question:'Вопрос номер '+i,answer:'Пример ответа для тестовой беседы. '.repeat(28)}))
  const ids=[]
  const rows=[]
  for(let n=1;n<=500;n++){
    const id=randomUUID()
    ids.push(id)
    db.transaction(true,()=>db.save({id,createdAt:Date.now(),turns,branches:[],notes:[]}))
    if(![10,100,500].includes(n))continue
    cached.list()
    const times=[[],[]]
    for(let i=0;i<11;i++){
      external.edit('/rename',{id:ids[i%n],title:'Название '+i})
      const lists=[]
      for(const k of [i%2,1-i%2]){
        const store=k===0?history(dir):cached
        const start=performance.now()
        lists[k]=store.list()
        const elapsed=performance.now()-start
        if(k===0)store.close()
        if(i>=2)times[k].push(elapsed)
      }
      assert.deepEqual(lists[0],lists[1])
    }
    const [coldMs,updatedMs]=times.map(samples=>+samples.sort((a,b)=>a-b)[4].toFixed(2))
    rows.push({chats:n,coldMs,updatedMs})
  }
  cached.close(); external.close(); db.close()
  console.table(rows)
}finally{rmSync(dir,{recursive:true,force:true})}
