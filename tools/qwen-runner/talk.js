const el=id=>document.getElementById(id)
const model=el('model'),input=el('input'),notice=el('notice'),feed=el('feed'),send=el('send')
const startMath=new URLSearchParams(location.search).get('view')==='math'
const startGuest=new URLSearchParams(location.search).get('view')==='guest'
const token=location.hash.slice(1)||sessionStorage.token
sessionStorage.token=token
history.replaceState(null,'','/')
let current='',branch='root',chat=null,controller=null
el('graphs').onclick=()=>openMath()
for(const btn of document.querySelectorAll('dialog .close'))btn.onclick=()=>btn.closest('dialog').close()
async function api(path,data={},signal){
 const res=await fetch(path,{method:'POST',headers:{'X-Session':token,'Content-Type':'application/json'},body:JSON.stringify(data),signal})
 if(res.status===412){
  const message='В памяти уже есть другая модель. Выгрузите её или разрешите совместную загрузку, затем повторите действие.'
  openMemory(message)
  throw Error(message)
 }
 if(res.status===409) throw Error('Модель занята в другой вкладке или в гостевом чате.')
 if(res.status===422) throw Error('Беседа заполнена. Начните новую.')
 if(!res.ok) throw Error('Снова откройте Kepos через Plasma или командой make kepos.')
 return res
}
function showError(e){
 notice.textContent=e.name==='AbortError'?'Генерация остановлена.':e instanceof TypeError?'Снова откройте Kepos через Plasma или командой make kepos.':e.message
}
let defaultRoots=[]
async function settings(roots){
 const line=el('folderStatus')
 try{
  line.textContent='Проверяю папки…'
  const s=await (await api('/settings',{roots})).json()
  defaultRoots=s.defaults
  el('ollamaRoot').textContent=s.ollama
  el('roots').value=s.roots.join('\n')
  el('fileCount').textContent='Найдено моделей GGUF · '+s.models.length
  el('files').replaceChildren(...s.models.map(m=>{
    const button=document.createElement('button')
    const name=document.createElement('small')
    name.textContent=m.path
    const active=[...model.options].some(o=>o.value==='llama'&&o.textContent.endsWith(' · '+m.name))
    button.append(m.name+(active?'  •  загружена':''),name)
    button.onclick=async()=>{
      if(active){model.value='llama';el('preferences').close();return}
      try{
        const result=await (await api('/load',{id:m.id,...loadPolicy()})).json()
        if(result.error){line.textContent=result.error;return}
        el('preferences').close()
        await waitForModel()
      }catch(err){line.textContent=err.message}
    }
    return button
  }))
  line.textContent=[roots?'Настройки сохранены.':'',s.missing.length?'Недоступно папок: '+s.missing.length+'. Они пропущены.':'',s.limited?'Достигнут лимит сканирования.':''].join(' ')
 }catch{line.textContent='Проверьте пути. До 16 папок, по одной на строке.'}
}
el('settings').onclick=()=>{el('preferences').showModal();settings()}
el('save').onclick=()=>settings(el('roots').value.split('\n').map(s=>s.trim()).filter(Boolean))
el('defaults').onclick=()=>{el('roots').value=defaultRoots.join('\n')}
el('start').onclick=async()=>{try{await api('/start',loadPolicy());await waitForModel()}catch(e){showError(e)}}
async function waitForModel(){
 el('start').disabled=true
 try{
  notice.textContent='Запускаю llama.cpp. Подождите загрузки модели…'
  for(let i=0;i<40;i++){
   await new Promise(resolve=>setTimeout(resolve,3000))
   if(controller)continue
   await refresh()
   if([...model.options].some(o=>o.value==='llama')){
    model.value='llama'
    notice.textContent='Модель готова.'
    return
   }
  }
  notice.textContent='Проверьте окно запуска Qwen и обновите список.'
 }catch(e){showError(e)}
 finally{el('start').disabled=false}
}
input.oninput=()=>{input.style.height='auto';input.style.height=input.scrollHeight+'px'}
input.onkeydown=e=>{
 if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){
  e.preventDefault()
  if(!controller)document.querySelector('form').requestSubmit()
 }
}

const json=async(path,data)=>await (await api(path,data)).json()
const active=()=>({id:current,branch})
const mobile=matchMedia('(max-width:920px)')
const collapsed=new Set()
const parentDrafts=new Map()
const drafts=[]
let sessions=[],selected=null,opening=0,stream=null
function element(tag,style='',text=''){
 const node=document.createElement(tag)
 node.className=style
 if(text)node.textContent=text
 return node
}
function button(label,click,style='',tip=''){
 const b=element('button',style,label)
 b.type='button'
 b.onclick=click
 if(tip){b.title=tip;b.setAttribute('aria-label',tip)}
 return b
}
function historyVisible(visible){
 document.body.classList.toggle('collapsed',!visible)
 el('shade').hidden=!visible||!mobile.matches
}
el('hideHistory').onclick=el('shade').onclick=()=>historyVisible(false)
el('showHistory').onclick=()=>historyVisible(true)
mobile.onchange=()=>historyVisible(!mobile.matches)
historyVisible(!mobile.matches)
function applyTheme(value){
 const root=document.documentElement
 el('theme').value=value
 for(const swatch of el('swatches').children)
  swatch.setAttribute('aria-pressed',String(swatch.dataset.theme===value))
 if(root.dataset.theme===value)return
 root.dataset.theme=value
 for(const frame of document.querySelectorAll('.diagram'))frame.src='/diagram'
}
// Apply immediately. Serialize preference writes when comparing palettes quickly.
let themeSave=Promise.resolve()
function chooseTheme(value){
 applyTheme(value)
 themeSave=themeSave.then(()=>json('/theme',{theme:value})).catch(()=>{
  notice.textContent='Тема изменена в этой вкладке. Не удалось сохранить выбор на диске.'
 })
}
for(const option of el('theme').options){
 const swatch=button('',()=>chooseTheme(option.value),'swatch',option.textContent)
 swatch.dataset.theme=option.value
 el('swatches').append(swatch)
}
el('theme').onchange=()=>chooseTheme(el('theme').value)
applyTheme(document.documentElement.dataset.theme)

function tree(){
 const list=el('sessions')
 list.replaceChildren()
 for(const {id,label,branches} of sessions){
  function row(host,key,title,depth,originalTitle){
   const children=branches.filter(b=>b.parent===key)
   const line=element('div','tree')
   if(id===current&&key===branch)line.classList.add('active')
   const code=id+key
   if(children.length){
    const fold=button(collapsed.has(code)?'›':'⌄',()=>{
      if(collapsed.has(code))collapsed.delete(code)
      else collapsed.add(code)
      tree()
    },'toggle','Свернуть или раскрыть ветки')
    fold.setAttribute('aria-expanded',String(!collapsed.has(code)))
    line.append(fold)
   }else if(depth)line.append(element('small','','↳'))
   const open=button(title,()=>select(id,key),'title',originalTitle||title)
   const menu=button('…',()=>manage(id,key,originalTitle||title),'menu','Переименовать или удалить · '+title)
   menu.disabled=open.disabled=!!controller
   line.append(open,menu)
   host.append(line)
   if(children.length&&!collapsed.has(code)){
    const nested=element('div',depth<5?'children':'')
    for(const child of children)row(nested,child.id,child.title,depth+1,child.originalTitle)
    host.append(nested)
   }
  }
  row(list,'root',label,0)
 }
 if(!sessions.length)list.append(element('p','','Здесь появятся беседы и ветки.'))
}
async function refresh(){
 try{
  pollMemory()
  const data=await json('/list')
  guestBadge(data.guest)
  el('start').hidden=!data.canLaunch||data.models.some(m=>m.id==='llama')
  const old=model.value
  model.replaceChildren(...data.models.map(m=>new Option(m.name,m.id)))
  if(data.models.some(m=>m.id===old))model.value=old
  if(!model.value)notice.textContent='Запустите llama.cpp на порту 8080 или Ollama, затем нажмите ↻.'
  sessions=data.chats
  for(const key of parentDrafts.keys()){
   const [id,path]=key.split('/')
   if(!sessions.some(s=>s.id===id&&(path==='root'||s.branches.some(b=>b.id===path))))parentDrafts.delete(key)
  }
  const session=sessions.find(s=>s.id===current)
  if(current&&!controller&&(!session||branch!=='root'&&!session.branches.some(b=>b.id===branch))){
   clear()
   notice.textContent='Эта беседа или ветка удалена.'
  }
  tree()
 }catch(e){showError(e)}
}
function clear(){
 opening++
 current=''
 branch='root'
 chat=null
 selected=null
 stream=null
 drafts.length=0
 input.value=''
 input.style.height=''
 notice.textContent=''
 for(const id of ['fork','messages','threads','map','preview'])el(id).replaceChildren()
 for(const id of ['fork','preview','selection','bottom'])el(id).hidden=true
 el('count').textContent='0'
 el('empty').hidden=false
 CSS.highlights?.clear()
 tree()
 if(mobile.matches)historyVisible(false)
 notesVisible(false)
}
function render(data){
 clear()
 current=data.id
 branch=data.branch
 chat=data
 const key=current+'/'+branch
 if(parentDrafts.has(key)){
  input.value=parentDrafts.get(key)
  parentDrafts.delete(key)
  input.oninput()
 }
 const forks=new Map(data.branches.map(b=>[b.id,b]))
 for(const turn of data.turns){
  const parent=forks.get(turn.branch)
  if(parent){
   const line=element('div','wrap origin')
   line.append(element('small','','ВЕТКА'),element('strong','',parent.title),element('p','',parent.quote))
   el('messages').append(line)
   forks.delete(turn.branch)
  }
  message(turn,'question')
  message(turn,'answer')
 }
 const fork=forks.get(branch)
 if(fork){
  el('fork').hidden=false
  el('fork').append(element('small','','НОВАЯ ВЕТКА'),element('strong','',fork.title),element('p','',fork.quote),
   button('↑ К выделенному фрагменту',()=>jump(fork)))
 }
 const name=data.turns.at(-1)?.model
 if([...model.options].some(o=>o.value===name))model.value=name
 else notice.textContent='Предыдущая модель недоступна. Выберите другую.'
 tree()
 annotations()
 feed.scrollTop=feed.scrollHeight
 locate()
}
async function select(id,key){
 if(controller)return
 try{
  const generation=++opening
  const data=await json('/read',{id,branch:key})
  if(generation===opening&&!controller)render(data)
 }catch(e){showError(e)}
}
el('fresh').onclick=()=>{clear();input.focus()}
el('refresh').onclick=()=>{notice.textContent='';refresh()}

// Sidebar actions share a keyboard-accessible editor and explicit removal step.
const action=el('action'),value=el('value'),apply=el('apply')
let editorId=0
function editor({title,caption='',quote='',initial='',max=100,label,submit,remove,question=false}){
 const serial=++editorId
 el('actionTitle').textContent=title
 el('snippet').textContent=quote
 el('snippet').hidden=!quote
 el('caption').textContent=caption
 value.value=initial
 value.placeholder=question?'Что хотите уточнить?':''
 el('questionHint').hidden=!question
 value.enterKeyHint=question?'send':'enter'
 value.maxLength=max
 value.rows=max===100?1:4
 value.hidden=!max
 el('feedback').textContent=''
 el('remove').hidden=!remove
 el('remove').onclick=remove||null
 apply.textContent=label
 apply.disabled=false
 apply.onclick=async()=>{
  if(max&&!value.value.trim()){value.focus();return}
  apply.disabled=true
  try{
   await submit(value.value.trim())
   if(serial===editorId)action.close()
  }catch(e){if(serial===editorId)el('feedback').textContent=e.message}
  finally{if(serial===editorId)apply.disabled=false}
 }
 if(!action.open)action.showModal()
 if(max){value.focus();value.select()}
 else el('cancel').focus()
}
value.onkeydown=e=>{
 if(e.key==='Enter'&&!e.isComposing&&(value.rows===1||e.metaKey||e.ctrlKey||value.enterKeyHint==='send'&&!e.shiftKey)){
  e.preventDefault()
  apply.click()
 }
}
el('cancel').onclick=()=>action.close()
action.onclose=()=>{
 if(action.open)return
 editorId++
 for(const id of ['snippet','caption','feedback'])el(id).textContent=''
 value.value=''
 apply.onclick=el('remove').onclick=null
}
function manage(id,key,title){
 const target={id,branch:key},root=key==='root'
 editor({title:root?'Название беседы':'Название ветки',initial:title,caption:'Название',label:'Сохранить',
  submit:async title=>{
    const data=await json('/rename',{...target,title})
    if(current===id){
     chat.branches=data.branches
     if(branch===key&&!root&&!el('fork').hidden)el('fork').querySelector('strong').textContent=title
     for(const b of el('messages').querySelectorAll('.origin')){
      const info=chat.branches.find(f=>f.id===b.nextElementSibling.dataset.atBranch)
      if(info)b.querySelector('strong').textContent=info.title
     }
    }
    await refresh()
  },
  remove:()=>editor({title:root?'Удалить всю беседу?':'Удалить ветку?',quote:title,max:0,
    caption:root?'Файл беседы, все сообщения, ветки и заметки будут удалены с этого Mac. Отменить нельзя.':
      'Эта ветка, её продолжения и заметки на их сообщениях будут удалены. Отменить нельзя.',
    label:'Удалить навсегда',submit:async()=>{
     const data=await json('/delete',{...target,confirm:true})
     if(current===id){
      if(root)clear()
      else if(branch!=='root'&&!data.branches.some(b=>b.id===branch))render(data)
      else chat.branches=data.branches
     }
     for(const code of collapsed)if(code.startsWith(id))collapsed.delete(code)
     sessions=sessions.filter(item=>item.id!==id)
     tree()
     await refresh()
    }})
 })
}

function message(turn,side){
 const asking=side==='question',text=turn[side]
 el('empty').hidden=true
 const box=element('article',asking?'user':'answer')
 box.dataset.atBranch=turn.branch
 const wrapper=element('div','wrap'),meta=element('div','meta')
 const name=asking?'ВЫ  /  '+String(el('map').childElementCount+1).padStart(2,'0'):
   turn.model==='llama'?'LLAMA.CPP':turn.model.replace('ollama:','OLLAMA · ')
 const content=element('div','content')
 content.dataset.side=side
 content.dataset.at=turn.id
 const fragment=()=>({at:content.dataset.at,side,start:0,quote:content.textContent.trim().slice(0,500)})
 meta.append(element('small','',name),button('＋ Заметка',()=>annotate(fragment()),'minor'),
   button('⑂ Ветка',()=>forkHere(fragment()),'minor'))
 if(asking||!text)content.textContent=text
 else formatted(content,text)
 wrapper.append(meta,content)
 box.append(wrapper)
 el('messages').append(box)
 if(asking)mapQuestion(box,text)
 return content
}
function mapQuestion(box,text){
 const map=el('map'),preview=el('preview')
 const n=map.childElementCount+1
 const hide=()=>{preview.hidden=true}
 const b=button('',()=>{hide();box.scrollIntoView({block:'start'})})
 b.setAttribute('aria-label','Вопрос '+n+' · '+text.slice(0,160))
 b.onpointerenter=b.onfocus=()=>{
  const rect=b.getBoundingClientRect()
  preview.textContent=n+'  ·  '+text
  preview.hidden=false
  preview.style.right=(innerWidth-rect.left+8)+'px'
  preview.style.top=Math.max(8,Math.min(innerHeight-preview.offsetHeight-8,rect.top-preview.offsetHeight/2))+'px'
 }
 b.onpointerleave=b.onblur=hide
 map.append(b)
}
function locate(){
 el('bottom').hidden=feed.scrollHeight-feed.scrollTop-feed.clientHeight<50
 const users=feed.querySelectorAll('article.user'),top=feed.getBoundingClientRect().top+40
 let n=0
 for(let i=0;i<users.length&&users[i].getBoundingClientRect().top<top;i++)n=i
 if(el('bottom').hidden&&feed.scrollTop>0)n=users.length-1
 const map=el('map')
 const prev=map.querySelector('.active'),next=map.children[n]
 if(next&&prev!==next){
  prev?.classList.remove('active')
  next.classList.add('active')
  if(map.scrollHeight>map.clientHeight)map.scrollTop=next.offsetTop-map.offsetTop-map.clientHeight/2
 }
}
feed.addEventListener('scroll',()=>{locate();el('selection').hidden=true})
new ResizeObserver(locate).observe(el('messages'))
el('bottom').onclick=()=>{feed.scrollTop=feed.scrollHeight}
function notesVisible(visible){
 el('notebook').hidden=!visible
 el('notes').setAttribute('aria-expanded',String(visible))
}
el('notes').onclick=()=>notesVisible(el('notebook').hidden)
el('hideNotes').onclick=()=>notesVisible(false)

// Offsets refer to rendered text, so repeated phrases point to the selected occurrence.
function selectionMenu(){
 const menu=el('selection'),selection=getSelection()
 menu.hidden=true
 if(action.open||selection.isCollapsed||!selection.rangeCount)return
 const range=selection.getRangeAt(0)
 const host=range.startContainer.parentElement?.closest('.content')
 if(!host||host.dataset.at==='unsaved'||!host.contains(range.endContainer))return
 const raw=range.cloneContents().textContent,quote=raw.trim()
 if(!quote)return
 const before=document.createRange()
 before.selectNodeContents(host)
 before.setEnd(range.startContainer,range.startOffset)
 selected={...host.dataset,start:before.cloneContents().textContent.length+raw.indexOf(quote),quote:quote.slice(0,2000)}
 const rect=range.getBoundingClientRect()
 menu.hidden=false
 menu.style.top=Math.max(5,Math.min(innerHeight-menu.offsetHeight-5,rect.top>60?rect.top-menu.offsetHeight-6:rect.bottom+6))+'px'
 menu.style.left=Math.min(innerWidth-menu.offsetWidth-5,Math.max(5,rect.left+rect.width/2-menu.offsetWidth/2))+'px'
}
document.addEventListener('selectionchange',selectionMenu)
el('selection').onmousedown=e=>e.preventDefault()
el('annotate').onclick=()=>annotate(selected)
el('forkHere').onclick=()=>forkHere(selected)
function anchorRange(host,{start,quote}){
 const text=host.textContent
 if(!text.startsWith(quote,start))start=text.indexOf(quote)
 if(start<0)return
 const end=start+quote.length
 const walker=document.createTreeWalker(host,NodeFilter.SHOW_TEXT)
 const range=document.createRange()
 let i=0,node
 while((node=walker.nextNode())){
  const length=node.length
  if(i<=start&&start<i+length)range.setStart(node,start-i)
  if(end<=i+length){range.setEnd(node,end-i);return range}
  i+=length
 }
}
function contentFor({at,side}){
 return feed.querySelector('.content[data-at="'+CSS.escape(at)+'"][data-side="'+side+'"]')
}
function jump(note){
 if(innerWidth<=1100)notesVisible(false)
 const host=contentFor(note)
 if(!host)return
 const range=anchorRange(host,note)
 const rect=(range||host).getBoundingClientRect()
 feed.scrollTop+=rect.top-feed.getBoundingClientRect().top-feed.clientHeight*.32
 if(range&&CSS.highlights){
   CSS.highlights.set('focus',new Highlight(range))
   setTimeout(()=>CSS.highlights.delete('focus'),2000)
 }
}
function annotations(){
 const notes=chat?.notes||[],threads=el('threads')
 el('count').textContent=notes.length+drafts.length
 threads.replaceChildren()
 const highlights=[]
 function draw(n,parent,depth){
   const box=element('div','note')
   if(!n.parent){
    const host=contentFor(n)
    const range=host&&anchorRange(host,n)
    if(range)highlights.push(range)
    box.append(button(n.quote,()=>jump(n),'quote'))
   }
   const actions=element('div','actions')
   actions.append(button('Ответить',()=>annotate(n,'reply')),button('Ветка',()=>forkHere(n)),button('Править',()=>annotate(n,'edit')))
   box.append(element('div','body',n.text),actions)
   const children=notes.filter(item=>item.parent===n.id)
   if(children.length){
    const group=element('div',depth<5?'children':'')
    for(const child of children)draw(child,group,depth+1)
    box.append(group)
   }
   parent.append(box)
 }
 for(const n of notes)if(!n.parent)draw(n,threads,0)
 for(const draft of drafts){
   const box=element('div','note draft')
   box.append(element('small','',draft.pending?'ПОСЛЕ ОТВЕТА':'НЕ СОХРАНЕНО'),
    element('p','quote',draft.quote),element('div','body',draft.text))
   if(!draft.pending)box.append(element('p','','Скопируйте текст до выхода из беседы.'))
   if(!draft.pending||draft.pending===stream)box.append(button('Убрать',()=>{
    drafts.splice(drafts.indexOf(draft),1)
    annotations()
   }))
   threads.append(box)
 }
 if(CSS.highlights)CSS.highlights.set('notes',new Highlight(...highlights))
}
function fragmentData(n){
 return {at:n.at,side:n.side,start:n.start,quote:n.quote}
}
// A partial turn does not have a persistent ID. Keep notes in this tab until it does.
async function settleNotes(pending,saved){
 annotations()
 for(const draft of drafts.filter(d=>d.pending===pending)){
  if(!drafts.includes(draft))continue
  if(saved){
   try{
    const data=await json('/note',{...active(),...fragmentData(draft),at:saved.turn,text:draft.text})
    chat.notes=data.notes
    const index=drafts.indexOf(draft)
    if(index>=0)drafts.splice(index,1)
    continue
   }catch{notice.textContent='Не удалось сохранить заметку. Откройте «Заметки» и скопируйте текст.'}
  }
  draft.pending=null
 }
 annotations()
}
function fromSelection(n,config,submit,wait=false){
 el('selection').hidden=true
 getSelection().removeAllRanges()
 if(!n?.quote){notice.textContent='Выберите уже появившийся фрагмент.';return}
 const anchor=fragmentData(n)
 const pending=stream
 editor({...config,quote:n.quote,submit:async text=>{
   if(!wait&&anchor.at==='pending'&&pending&&pending===stream){
    drafts.push({...anchor,text,pending})
    annotations()
    notesVisible(true)
    return
   }
   if((wait||anchor.at==='pending')&&pending){
    el('feedback').textContent=wait?'Отправлю после окончания ответа…':'Сохраню после окончания ответа…'
    const serial=editorId
    const saved=await pending
    if(!action.open||editorId!==serial)return
    if(anchor.at==='pending'){
     if(!saved)throw Error('Ответ не сохранён. Скопируйте текст перед закрытием.')
     anchor.at=saved.turn
    }
   }
   await submit({...active(),...anchor},text)
 }})
}
function annotate(n,mode){
 const edit=mode==='edit',reply=mode==='reply'
 fromSelection(n,{title:edit?'Изменить заметку':reply?'Ответ на заметку':'Новая заметка',
   caption:'Только для вас',max:4000,initial:edit?n.text:'',label:'Сохранить',
   remove:edit?()=>editor({title:'Удалить заметку и ответы?',quote:n.text,max:0,label:'Удалить навсегда',submit:async()=>{
    const data=await json('/delete',{...active(),note:n.id,confirm:true})
    chat.notes=data.notes
    annotations()
   }}):null
 },async(anchor,text)=>{
   const data=await json('/note',{...anchor,note:edit?n.id:undefined,parent:reply?n.id:'',text})
   chat.notes=data.notes
   annotations()
   notesVisible(true)
   if(!edit)el('threads').lastElementChild?.scrollIntoView({block:'nearest'})
 })
}
function forkHere(n){
 fromSelection(n,{title:'Новая ветка',caption:'Первый вопрос в ветке',max:8000,question:true,label:'Создать и отправить ↑'},
 async(anchor,question)=>{
  const serial=editorId,chosen=model.value
  const data=await json('/branch',{...anchor,question})
  if(!action.open||editorId!==serial){await refresh();return}
  if(input.value)parentDrafts.set(current+'/'+branch,input.value)
  const session=sessions.find(s=>s.id===data.id)
  if(session)session.branches=data.branches
  for(const node of data.branches)collapsed.delete(data.id+node.parent)
  render(data)
  if(chosen)model.value=chosen
  input.value=question
  input.oninput()
  action.close()
  // Reuse the normal submit path, including its memory guard and retry draft.
  document.querySelector('form').requestSubmit()
  requestAnimationFrame(()=>input.focus({preventScroll:true}))
 },true)
}

async function suggestTitle(id,key,turn){
 try{
  const {title}=await json('/title',{id,branch:key,turn})
  if(!title)return
  const session=sessions.find(s=>s.id===id)
  if(!session)return
  if(key==='root')session.label=title
  else{
   const item=session.branches.find(b=>b.id===key)
   if(!item)return
   item.title=title
   if(current===id){
    const local=chat.branches.find(b=>b.id===key)
    if(local)local.title=title
    for(const marker of el('messages').querySelectorAll('.origin')){
     if(marker.nextElementSibling?.dataset.atBranch===key)marker.querySelector('strong').textContent=title
    }
   }
  }
  tree()
 }catch{ /* Keep the immediate title if the local model is unavailable. */ }
}

function sending(busy){
 for(const id of ['model','settings','fresh','refresh','start'])el(id).disabled=busy
 send.textContent=busy?'Стоп':'Отправить ↑'
 send.classList.toggle('stop',busy)
 tree()
}
document.querySelector('form').onsubmit=async e=>{
 e.preventDefault()
 if(controller){controller.abort();return}
 const question=input.value.trim()
 if(!question)return
 if(!model.value){notice.textContent='Сначала выберите локальную модель.';return}
 const data={question,model:model.value,...active(),...loadPolicy()}
 opening++
 controller=new AbortController()
 let resolveTurn,saved
 stream=new Promise(resolve=>{resolveTurn=resolve})
 sending(true)
 notice.textContent='Проверяю модель…'
 let res
 try{res=await api('/send',data,controller.signal)}
 catch(err){
  controller=stream=null
  sending(false)
  resolveTurn()
  showError(err)
  return
 }
 if(input.value.trim()===question){input.value='';input.style.height=''}
 if(!el('fork').hidden){
   const origin=element('div','wrap origin')
   el('fork').firstChild.textContent='ВЕТКА'
   origin.append(...[...el('fork').children].slice(0,3))
   el('messages').append(origin)
   el('fork').hidden=true
 }
 const turn={...data,id:'pending',answer:''}
 const own=message(turn,'question'),out=message(turn,'answer')
 // Only the act of sending reveals the new question. Tokens never move the viewport.
 feed.scrollTop=feed.scrollHeight
 notice.textContent='Модель готовит ответ…'
 try{
  const result=await readAnswer(res,out,()=>{notice.textContent=''})
  saved=result.saved
  current=saved.id
  turn.id=own.dataset.at=out.dataset.at=saved.turn
  turn.answer=result.answer
  if(selected?.at==='pending')selected.at=saved.turn
  chat??={id:current,branches:[],turns:[],notes:[]}
  const first=!chat.turns.some(t=>t.branch===branch)
  chat.turns.push(turn)
  await refresh()
  if(first)suggestTitle(current,branch,saved.turn)
 }catch(err){
  out.append(' [не сохранено]')
  for(const node of [own,out]){
    node.dataset.at='unsaved'
    for(const b of node.parentElement.querySelectorAll('.minor'))b.disabled=true
  }
  if(!input.value)input.value=question
  showError(err)
 }finally{
  const pending=stream
  stream=null
  if(drafts.some(d=>d.pending===pending))await settleNotes(pending,saved)
  controller=null
  sending(false)
  resolveTurn(saved)
 }
}
const ram=el('ram'),ramStatus=el('memoryStatus')
let pulse=null,scanning=0,releasing=false
function formatSize(bytes){
 return bytes?(bytes/2**30).toLocaleString('ru-RU',{minimumFractionDigits:1,maximumFractionDigits:1})+' ГиБ':'нет данных'
}
function loadPolicy(){
 return {allowMultiple:el('multiple').checked}
}
function openMemory(message=''){
 if(!ram.open)ram.showModal()
 ramStatus.textContent=message
 pollMemory()
 clearInterval(pulse)
 pulse=setInterval(()=>{if(!releasing&&!action.open)pollMemory()},5000)
}
function confirmRelease(rows){
 editor({title:rows.length>1?'Выгрузить модели?':'Выгрузить модель?',max:0,
  quote:rows.map(r=>r.name).join('\n'),label:'Выгрузить',
  caption:'Файлы останутся на диске. '+(rows.some(r=>r.id==='llama')?'Для llama.cpp завершится сервер на порту 8080. ':'')+
   'Убедитесь, что другие программы не используют эти модели.',
  submit:async()=>{
    releasing=true
    const report=[]
    try{
      for(const {id,key,name} of rows){
        el('feedback').textContent='Выгружаю '+name+'…'
        try{
          const data=await json('/release',{id,key,confirm:true})
          report.push(name+' · '+(data.error||'выгружена'))
        }catch(e){report.push(name+' · '+e.message)}
      }
      ramStatus.textContent=report.join('\n')
      await refresh()
      await pollMemory()
    }finally{releasing=false}
  }})
}
async function pollMemory(){
 const seq=++scanning
 try{
  const state=await json('/memory')
  if(seq!==scanning)return
  const {rows,ollama,llama,total}=state
  const partial=!state.processes||[ollama,llama].includes('unknown')
  el('loaded').textContent=partial?(rows.length?rows.length+'+':'?'):rows.length
  if(!ram.open)return
  const status={online:'в сети',offline:'выключен',unknown:'нет данных'}
  el('capacity').textContent='ОЗУ '+formatSize(total)+'  ·  '+(partial?'обнаружено ':'в памяти ')+rows.length
  el('services').textContent='Сервер llama.cpp '+status[llama]+'   ·   Сервер Ollama '+status[ollama]+(state.processes?'':'   ·   процессы недоступны')
  const targets=rows.filter(r=>!r.reason)
  el('releaseAll').disabled=state.busy||!targets.length
  el('releaseAll').onclick=()=>confirmRelease(targets)
  const list=el('residents')
  list.replaceChildren()
  if(!rows.length)list.append(element('p','',partial?'Не удалось получить все данные.':'Загруженных моделей не обнаружено.'))
  for(const row of rows){
    const card=element('section','resident'),head=element('div','actions')
    const stop=button('Выгрузить',()=>confirmRelease([row]))
    stop.disabled=!!row.reason||state.busy
    head.append(element('small','',row.engine),stop)
    card.append(head,element('strong','',row.name))
    if(row.bytes){
      const bar=element('progress')
      bar.max=total
      bar.value=row.bytes
      bar.setAttribute('aria-label',row.name+' · '+formatSize(row.bytes))
      card.append(bar)
    }
    card.append(element('p','',formatSize(row.bytes)+' · '+row.basis+(row.weights?'   /   веса '+formatSize(row.weights):'')))
    if(row.reason||state.busy)card.append(element('p','reason',row.reason||'Дождитесь окончания операции.'))
    list.append(card)
  }
 }catch(e){el('loaded').textContent='?';ramStatus.textContent=e.message}
}
el('memory').onclick=el('inspectRam').onclick=()=>openMemory()
el('rescan').onclick=pollMemory
ram.onclose=()=>clearInterval(pulse)
setInterval(()=>{if(!document.hidden&&!ram.open&&!controller)pollMemory()},30000)

const sharing=el('sharing'),shareModel=el('shareModel')
let guestPoll,guestURL='',sharingRequest=0
function guestBadge(active){
  el('invite').classList.toggle('active',active)
  el('invite').textContent=active?'Гостевой чат активен':'Гостевой доступ'
  clearInterval(guestPoll)
  if(active)guestPoll=setInterval(()=>guestAccess(),5000)
}
function forgetLink(){
  guestURL=el('inviteURL').value=''
  el('qr').hidden=true
  el('qr').width=0
  el('copyLink').textContent='Скопировать'
}
async function guestAccess(action='status'){
  const request=++sharingRequest
  clearInterval(guestPoll)
  el('issue').disabled=el('revoke').disabled=true
  try{
    const info=await json('/guest',{action,model:shareModel.value})
    if(request!==sharingRequest)return
    if(info.error)throw Error(info.error)
    guestBadge(!!info.expires)
    if(!sharing.open)return
    el('shareError').textContent=''
    el('shareActive').hidden=!info.expires
    el('shareSetup').hidden=!!info.expires
    if(!info.url)forgetLink()
    if(!info.expires){
      shareModel.replaceChildren(...[...model.options].map(o=>new Option(o.text,o.value)))
      shareModel.value=model.value
      if(!shareModel.value)el('shareError').textContent='Сначала подключите локальную модель.'
      return
    }
    const until=new Date(info.expires).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})
    el('shareInfo').textContent=info.label+' · до '+until
    el('shareState').textContent=info.used?'Гость вошёл. Ссылка больше не действует.':'Покажите QR-код гостю или передайте ему ссылку. Она сработает один раз.'
    el('shareLink').hidden=!info.url
    if(info.url&&info.url!==guestURL){
      guestURL=el('inviteURL').value=info.url
      if(!info.code)return
      const png=Uint8Array.from(atob(info.code),c=>c.charCodeAt(0))
      const image=await createImageBitmap(new Blob([png],{type:'image/png'}))
      if(request===sharingRequest&&sharing.open){
        const canvas=el('qr')
        canvas.width=canvas.height=image.width*5
        const ctx=canvas.getContext('2d')
        ctx.imageSmoothingEnabled=false
        ctx.drawImage(image,0,0,canvas.width,canvas.height)
        canvas.hidden=false
      }
      image.close()
    }
  }catch(error){
    el('shareError').textContent=error.message
  }finally{
    if(request===sharingRequest){
      el('issue').disabled=!shareModel.value
      el('revoke').disabled=false
    }
  }
}
el('invite').onclick=()=>{
  el('shareActive').hidden=el('shareSetup').hidden=true
  sharing.showModal()
  guestAccess()
}
sharing.onclose=forgetLink
el('issue').onclick=()=>guestAccess('open')
el('revoke').onclick=()=>guestAccess('close')
el('copyLink').onclick=async()=>{
  try{
    await navigator.clipboard.writeText(guestURL)
    el('copyLink').textContent='Скопировано'
  }catch{
    el('inviteURL').select()
    el('shareError').textContent='Нажмите ⌘C, чтобы скопировать ссылку.'
  }
}

const initialRefresh=refresh()
if(startGuest)initialRefresh.then(()=>el('invite').click())
else if(startMath)openMath('sin(x)','yang')
else input.focus()
