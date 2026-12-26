// The invitation is exchanged only on a deliberate tap, never by a link preview.
const el=id=>document.getElementById(id)
const form=document.querySelector('form'),input=el('input'),send=el('send'),notice=el('notice')
let invitation=location.hash.slice(1),session=invitation?'':sessionStorage.getItem('guest'),controller
history.replaceState(null,'','/')
const offline='Связь прервалась. Проверьте Wi-Fi или попросите новую ссылку.'
async function request(route,data={}){
  const res=await fetch(route,{method:'POST',credentials:'omit',redirect:'error',
    headers:{'Content-Type':'application/json','X-Guest':route==='/join'?invitation:session},
    body:JSON.stringify(data),signal:controller?.signal})
  if(res.status===403)throw Error('Ссылка недействительна или уже использована. Попросите новую.')
  if(res.status===409)throw Error('Модель занята. Попробуйте ещё раз через минуту.')
  if(res.status===503)throw Error('Модель сейчас недоступна. Сообщите владельцу Mac.')
  if(!res.ok)throw Error('Не удалось выполнить запрос.')
  return res
}
function message(user,text=''){
  el('empty').hidden=true
  const article=document.createElement('article'),wrap=document.createElement('div'),body=document.createElement('div')
  article.className=user?'user':'answer'
  wrap.className='wrap'
  body.className='content'
  if(user)body.textContent=text
  else if(text)formatted(body,text)
  wrap.append(body)
  article.append(wrap)
  el('messages').append(article)
  return body
}
function failed(e){
  return e.name==='AbortError'?'Ответ остановлен.':e instanceof TypeError?offline:e.message
}
function expire(){
  controller?.abort()
  sessionStorage.removeItem('guest')
  session=null
  input.disabled=send.disabled=true
  el('until').textContent='СЕАНС ЗАВЕРШЁН'
  notice.textContent='Время вышло. Попросите новую ссылку.'
}
async function connect(){
  el('join').disabled=true
  try{
    if(!invitation&&!session)throw Error('Откройте полную ссылку из приглашения.')
    const info=await (await request(session?'/state':'/join')).json()
    if(info.session){
      session=info.session
      sessionStorage.setItem('guest',session)
      invitation=''
    }
    el('join').hidden=true
    form.hidden=el('reset').hidden=false
    el('label').textContent=info.label
    el('until').textContent='До '+new Date(info.expires).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})
    setTimeout(expire,Math.max(0,info.expires-Date.now()))
    el('empty').querySelector('h1').textContent='Что обсудим?'
    el('intro').textContent='Модель работает на Mac в этой сети. Память беседы ограничена 12 последними парами сообщений.'
    for(const turn of info.turns||[]){message(true,turn.question);message(false,turn.answer)}
    el('feed').scrollTop=el('feed').scrollHeight
  }catch(e){
    el('intro').textContent=failed(e)
    el('join').disabled=false
  }
}
el('join').onclick=connect
if(invitation&&!session)el('join').hidden=false
else connect()
input.onkeydown=e=>{
  if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){
    e.preventDefault()
    if(!controller)form.requestSubmit()
  }
}
form.onsubmit=async e=>{
  e.preventDefault()
  if(controller){controller.abort();return}
  const question=input.value.trim()
  if(!question||!session)return
  controller=new AbortController()
  send.textContent='Стоп'
  send.classList.add('stop')
  el('reset').disabled=true
  notice.textContent='Модель готовит ответ…'
  let out
  try{
    const res=await request('/send',{question})
    if(input.value.trim()===question)input.value=''
    message(true,question)
    out=message(false)
    el('feed').scrollTop=el('feed').scrollHeight
    await readAnswer(res,out,()=>{notice.textContent=''})
  }catch(error){
    if(out)out.append(' [прервано]')
    if(!input.value)input.value=question
    if(session)notice.textContent=failed(error)
  }finally{
    controller=null
    el('reset').disabled=false
    send.classList.remove('stop')
    send.textContent='Отправить ↑'
  }
}
el('reset').onclick=async()=>{
  if(!confirm('Очистить гостевую беседу?'))return
  try{
    if(session)await request('/clear')
  }catch(e){notice.textContent=failed(e)}
  finally{
    el('messages').replaceChildren()
    el('empty').hidden=false
  }
}
