// The input is model output. Build DOM nodes, never interpret HTML.
function inline(host,line,live=false){
  const re=/\\\((.+?)\\\)|(?<![\\$])\$(?!\s)([^$\n]*?\S)\$(?![\d$])|(\*\*|\\\*\\\*)([^*\n]+?)\3|`([^`\n]+)`/g
  let i=0
  for(const m of line.matchAll(re)){
    host.append(line.slice(i,m.index))
    if(m[1]||m[2]){
      const source=m[1]||m[2]
      const amount=source.match(/^([+−-]?\d+(?:[.,]\d+)?)\s*(°[СC]|[мкМГ]?(?:В|А|Ом|Гц|Вт|с|V|A|Hz|W|Ω)|мк[АВ]|[mkMG](?:V|A|Hz|W)|%)$/u)
      if(amount)host.append(amount[1]+'\u00a0'+amount[2])
      else if(m[2]&&/^[+−-]?\d+(?:[.,]\d+)?$/.test(source))host.append(source)
      else formatMath(host,source,false)
    }else{
      const el=document.createElement(m[3]?'strong':'code')
      if(m[3])inline(el,m[4])
      else el.textContent=m[5]
      host.append(el)
    }
    i=m.index+m[0].length
  }
  const rest=line.slice(i)
  // Preview an open span only on the line still being typed. Never add
  // synthetic delimiters to the source used for history or the next turn.
  const open=live&&rest.match(/(\*\*|\\\*\\\*)([^*\n]*?)(?:\\?\*)?$|`([^`\n]*)$/)
  if(open){
    host.append(rest.slice(0,open.index))
    const el=document.createElement(open[1]?'strong':'code')
    if(open[1])inline(el,open[2])
    else el.textContent=open[3]
    host.append(el)
  }else host.append(live?rest.replace(/(?:\\?\*|``)$/,''):rest)
}

function cells(line){
  if(!line?.includes('|'))return []
  const row=['']
  let code=false
  line=line.trim()
  for(let i=0;i<line.length;i++){
    const c=line[i]
    if(c==='\\'&&line[i+1]==='|'){row[row.length-1]+=line[++i];continue}
    if(c==='`')code=!code
    if(!code&&c==='|')row.push('')
    else row[row.length-1]+=c
  }
  if(!row.at(-1))row.pop()
  if(!row[0])row.shift()
  return row.map(cell=>cell.trim())
}
function tableAt(lines,index){
  const head=cells(lines[index]),sep=cells(lines[index+1])
  if(!head.length||head.length!==sep.length||!sep.every(s=>/^:?-{3,}:?$/.test(s)))return
  const rows=[]
  for(let i=index+2;i<lines.length;i++){
    const row=cells(lines[i])
    if(!row.length||row.length>head.length)break
    rows.push(row)
  }
  const align=sep.map(s=>s.endsWith(':')?s.startsWith(':')?'center':'right':'left')
  return {head,rows,align}
}
function prose(node,s,live=false){
  // Some models flatten the header, separator and rows into a single line.
  const lines=s.split('\n').flatMap(line=>{
    if(/^\s*\|.*\|\s+\|\s*:?-{3,}/.test(line)){
      const parts=line.split(/(?<=\|)[ \t]+(?=\|)/)
      if(tableAt(parts,0))return parts
    }
    return [line]
  })
  let afterTable=false
  for(let i=0;i<lines.length;i++){
    const line=lines[i],data=tableAt(lines,i),last=live&&i===lines.length-1
    if(i&&!data&&!afterTable)node.append('\n')
    afterTable=!!data
    if(data){
      const wrapper=document.createElement('div'),table=document.createElement('table')
      wrapper.className='table'
      const head=table.createTHead(),body=table.createTBody()
      for(const row of [data.head,...data.rows]){
        const header=row===data.head
        const tr=(header?head:body).insertRow()
        data.align.forEach((align,j)=>{
          const cell=document.createElement(header?'th':'td')
          if(header)cell.scope='col'
          cell.style.textAlign=align
          inline(cell,row[j]||'')
          tr.append(cell)
        })
      }
      wrapper.append(table)
      node.append(wrapper)
      i+=data.rows.length+1
    }else if(/^#{1,6}\s+/.test(line)){
      const title=document.createElement('strong')
      title.className='heading'
      inline(title,line.replace(/^#{1,6}\s+/,''),last)
      node.append(title)
    }else inline(node,line.replace(/^[-*] /,'• '),last)
  }
}

function diagram(node,pre){
  const frame=document.createElement('iframe'),details=document.createElement('details')
  const summary=document.createElement('summary')
  summary.textContent='Mermaid · исходный текст'
  details.append(summary,pre)
  frame.setAttribute('sandbox','allow-scripts')
  frame.title='Диаграмма Mermaid'
  frame.src='/diagram'
  frame.loading='lazy'
  frame.className='diagram'
  node.append(frame,details)
}
if(typeof window!=='undefined')window.addEventListener('message',event=>{
  if(event.origin!=='null')return
  const frame=[...document.querySelectorAll('iframe.diagram')].find(f=>f.contentWindow===event.source)
  if(!frame)return
  const details=frame.nextElementSibling
  if(event.data?.ready){
    const colors=getComputedStyle(document.body)
    event.source.postMessage({code:details.querySelector('pre').textContent,
      dark:colors.colorScheme!=='light',background:colors.backgroundColor},'*')
  }else if(event.data?.failed){
    frame.remove()
    details.open=true
    details.firstChild.textContent='Mermaid · показан исходный текст'
  }else if(Number.isFinite(event.data?.height))frame.height=Math.min(1600,Math.max(36,event.data.height))
})

// A blank line outside a block or a closing fence seals a prefix. The last
// paragraph stays editable: the following line may turn it into a table.
function* markdownParts(text,live){
  let start=0,match
  const markers=/```|\$\$|\\\[|\n\n/g
  while((match=markers.exec(text))){
    const mark=match[0]
    if(mark==='\n\n'){
      yield {type:'prose',value:text.slice(start,markers.lastIndex),end:markers.lastIndex}
      start=markers.lastIndex
      continue
    }
    const fence=mark==='```',close=mark==='\\['?'\\]':mark
    const from=fence?text.indexOf('\n',markers.lastIndex)+1:markers.lastIndex
    const to=from?text.indexOf(close,from):-1
    if(to<0&&!live&&(!fence||!from))continue
    if(match.index>start)yield {type:'prose',value:text.slice(start,match.index)}
    if(to<0){
      // Keep unfinished code and display math inert, including plot/Mermaid.
      yield {type:'pre',value:from?text.slice(from):''}
      return
    }
    const lang=fence?text.slice(markers.lastIndex,from).trim().toLowerCase():'math'
    const type=['tex','math','latex'].includes(lang)?'math':
      ['plot','mermaid'].includes(lang)?lang:'pre'
    start=markers.lastIndex=to+close.length
    yield {type,value:text.slice(from,to),end:start}
  }
  if(start<text.length)yield {type:'prose',value:text.slice(start),live}
}

function drawMarkdown(node,text,live=false){
  let offset=0,count=0
  for(const part of markdownParts(text,live)){
    const {type,value}=part
    if(type==='prose')prose(node,value,part.live)
    else if(type==='math')formatMath(node,value.trim(),true)
    else if(type==='plot'&&!document.body.classList.contains('guest')){
      const expr=value.trim()
      const b=document.createElement('button')
      b.className='plot-button'
      b.textContent='↗  Построить график   ·   '+expr.slice(0,100)
      b.onclick=()=>openMath(expr)
      node.append(b)
    }else{
      const pre=document.createElement('pre')
      pre.textContent=value.trimEnd()
      if(type==='mermaid'&&!document.body.classList.contains('guest'))diagram(node,pre)
      else node.append(pre)
    }
    if(part.end){offset=part.end;count=node.childNodes.length}
  }
  return {offset,count}
}

function formatted(node,text){
  node.replaceChildren()
  drawMarkdown(node,text.replace(/\r\n/g,'\n'))
}

// Keep existing text nodes for selections, even inside a growing span or table.
function patchTail(node,old,next){
  for(const child of [...next.childNodes]){
    if(!old){node.append(child);continue}
    const sibling=old.nextSibling
    if(!old.isEqualNode(child)){
      if(old.nodeType===3&&child.nodeType===3&&child.data.startsWith(old.data))
        old.appendData(child.data.slice(old.length))
      else if(old.nodeType===1&&old.cloneNode(false).isEqualNode(child.cloneNode(false))&&
              !old.matches('iframe,button,math,details'))
        patchTail(old,old.firstChild,child)
      else old.replaceWith(child)
    }
    old=sibling
  }
  while(old){const sibling=old.nextSibling;old.remove();old=sibling}
}

function markdownStream(node){
  let tail='',last=null,frame=null
  function paint(live){
    frame=null
    tail=tail.replace(/\r\n/g,'\n')
    const next=document.createDocumentFragment()
    const {offset,count}=drawMarkdown(next,tail,live)
    patchTail(node,last?last.nextSibling:node.firstChild,next)
    tail=tail.slice(offset)
    // A failed diagram may remove its iframe, so use a node, not an index.
    for(let i=0;i<count;i++)last=last?last.nextSibling:node.firstChild
  }
  return {
    append(chunk){
      tail+=chunk
      if(frame===null)frame=requestAnimationFrame(()=>paint(true))
    },
    finish(){
      if(frame!==null)cancelAnimationFrame(frame)
      paint(false)
    }
  }
}

async function readAnswer(response,node,onText){
  const renderer=markdownStream(node)
  let pending='',answer='',saved
  try{
    const reader=response.body.pipeThrough(new TextDecoderStream()).getReader()
    while(true){
      const {value:chunk,done}=await reader.read()
      if(done)break
      const lines=(pending+chunk).split('\n')
      pending=lines.pop()
      for(const line of lines){
        const event=JSON.parse(line)
        if(event.error)throw Error(event.error)
        if(event.id)saved=event
        if(event.text){
          if(!answer)onText?.()
          answer+=event.text
          renderer.append(event.text)
        }
      }
    }
    if(!saved)throw Error('Ответ прерван.')
    return {answer,saved}
  }finally{
    renderer.finish()
  }
}
if(typeof module!=='undefined')module.exports={cells,tableAt,markdownParts,inline,readAnswer}
