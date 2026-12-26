// Only a small expression grammar is accepted. Model text is never JavaScript.
function curve(expression) {
  const source=expression.trim().toLowerCase().replace(/^(?:f\(x\)|y)\s*=\s*/,'').replaceAll('π','pi').replaceAll('−','-').replaceAll('²','^2')
  const tokens=source.match(/[a-z]+|(?:\d+(?:\.\d*)?|\.\d+)|[^\s]/g)||[]
  const functions={sin:Math.sin,cos:Math.cos,tan:Math.tan,exp:Math.exp,sqrt:Math.sqrt,abs:Math.abs,ln:Math.log,log:Math.log}
  const fail=()=>{throw Error('Проверьте скобки и знаки. Например, sin(x) + x^2/5')}
  if(tokens.length>100||source.length>200)fail()
  let i=0
  function parse(min=0){
    const token=tokens[i++]
    let left
    if(token==='x')left=x=>x
    else if(token==='pi')left=()=>Math.PI
    else if(token==='e')left=()=>Math.E
    else if(Number.isFinite(Number(token)))left=()=>Number(token)
    else if(token==='-'||token==='+'){
      const arg=parse(3)
      left=x=>token==='-'?-arg(x):arg(x)
    }else if(token==='('||Object.hasOwn(functions,token)){
      if(token!=='('&&tokens[i++]!=='(')fail()
      const arg=parse()
      if(tokens[i++]!==')')fail()
      left=token==='('?arg:x=>functions[token](arg(x))
    }else fail()
    while(i<tokens.length){
      const op=tokens[i]
      const priority={'+':1,'-':1,'*':2,'/':2,'^':4}[op]
      if(!Number.isInteger(priority)||priority<min)break
      i++
      const a=left,b=parse(priority+(op==='^'?0:1))
      left=x=>op==='+'?a(x)+b(x):op==='-'?a(x)-b(x):op==='*'?a(x)*b(x):op==='/'?a(x)/b(x):a(x)**b(x)
    }
    return left
  }
  const fn=parse()
  if(i!==tokens.length)fail()
  return fn
}

function formatMath(node,source,block){
  const box=document.createElement(block?'div':'span')
  if(block)box.className='formula'
  try{
    katex.render(source,box,{displayMode:block,output:'mathml',trust:false,throwOnError:true,maxSize:6,maxExpand:500,strict:'ignore'})
  }catch{box.textContent=source}
  node.append(box)
}

function formatted(node,text){
  node.replaceChildren()
  function inline(host,line){
    const re=/\\\(([\s\S]*?)\\\)|\$([^$\n]+)\$|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g
    let i=0
    for(const m of line.matchAll(re)){
      host.append(line.slice(i,m.index))
      if(m[1]||m[2])formatMath(host,m[1]||m[2],false)
      else{
        const el=document.createElement(m[3]?'strong':'code')
        el.textContent=m[3]||m[4]
        host.append(el)
      }
      i=m.index+m[0].length
    }
    host.append(line.slice(i))
  }
  function prose(s){
    const lines=s.split('\n')
    lines.forEach((line,i)=>{
      if(i)node.append('\n')
      const h=line.match(/^#{1,6}\s+(.+)/)
      if(h){
        const b=document.createElement('strong')
        b.className='heading'
        inline(b,h[1])
        node.append(b)
      }else inline(node,line.replace(/^[-*] /,'• '))
    })
  }
  let offset=0
  const blocks=/```([^\n]*)\n([\s\S]*?)```|\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\]/g
  for(const match of text.matchAll(blocks)){
    prose(text.slice(offset,match.index))
    offset=match.index+match[0].length
    const lang=(match[1]||'').trim().toLowerCase()
    if(match[2]===undefined||['tex','math','latex'].includes(lang)){
      formatMath(node,(match[2]||match[3]||match[4]||'').trim(),true)
    }else if(lang==='plot'){
      const expr=match[2].trim()
      const b=document.createElement('button')
      b.className='plot-button'
      b.textContent='↗  Построить график   ·   '+expr.slice(0,100)
      b.onclick=()=>openMath(expr)
      node.append(b)
    }else{
      const pre=document.createElement('pre')
      pre.textContent=match[2].trimEnd()
      node.append(pre)
    }
  }
  prose(text.slice(offset))
  if(/янг[а]?\s*[—–-]?\s*миллс|yang\s*[—–-]?\s*mills/i.test(text)){
    const button=document.createElement('button')
    button.className='plot-button'
    button.textContent='↗  Янг — Миллс · показать взаимодействие'
    button.onclick=()=>openMath('sin(x)','yang')
    node.append(document.createElement('br'),button)
  }
}

function drawInteraction(c,angle,g){
  const a=angle*Math.PI/180,x=197,y=276,len=145
  const dx=len*Math.cos(a),dy=-len*Math.sin(a)
  const gold='#ffcb77',mint='#76efd4',grey='#90aab5'
  function path(points,color,width=2,fill=false){
    c.beginPath()
    for(const [u,v] of points)c.lineTo(u,v)
    if(fill){c.fillStyle=color;c.fill()}
    else{c.strokeStyle=color;c.lineWidth=width;c.stroke()}
  }
  function text(label,x,y,color=grey,size=16){
    c.fillStyle=color;c.font=size+'px system-ui';c.fillText(label,x,y)
  }
  function arrow(u,v,color){
    const t=Math.atan2(v,u)
    path([[x,y],[x+u,y+v]],color,4)
    for(const side of [-.45,.45])path([[x+u,y+v],[x+u-15*Math.cos(t+side),y+v-15*Math.sin(t+side)]],color,4)
  }
  text('01   Внутреннее пространство',26,38)
  text('02   Нелинейный вклад',540,38)
  path([[509,22],[509,378]],'#233942',1)
  c.beginPath();c.arc(x,y,len,Math.PI,2*Math.PI);c.strokeStyle='#33515a';c.stroke()
  path([[x,y],[x+len,y],[x+len+dx,y+dy],[x+dx,y+dy]],'#62e8c633',1,true)
  path([[x+len,y],[x+len+dx,y+dy],[x+dx,y+dy]],'#387a72',2)
  c.beginPath();c.arc(x,y,38,-a,0);c.strokeStyle='#deeff3';c.stroke()
  arrow(len,0,mint);arrow(dx,dy,gold)
  text('A₁',x+len-10,y+32,mint,20);text('A₂',x+dx-9,y+dy-17,gold,20)
  text('θ = '+angle+'°',x-34,337,'#e2f0f2',21)
  const X=t=>551+245*t/Math.PI,Y=n=>310-n*107
  for(const val of [0,1,2]){
    path([[551,Y(val)],[798,Y(val)]],'#304750',1);text(val,528,Y(val)+5)
  }
  for(const n of [0,90,180])text(n+'°',X(n*Math.PI/180)-9,337)
  path(Array.from({length:181},(_,i)=>[X(i*Math.PI/180),Y(g*Math.sin(i*Math.PI/180))]),mint,3)
  const v=g*Math.sin(a)
  path([[X(a),310],[X(a),Y(v)]],gold)
  c.beginPath();c.arc(X(a),Y(v),6,0,2*Math.PI);c.fillStyle=gold;c.fill()
  text('g sin θ = '+Number(v.toFixed(3)),550,74,gold,19)
}

function openMath(expr='sin(x)',mode='slope'){
  const get=id=>document.getElementById(id)
  const dialog=get('math'),canvas=get('chart'),input=get('expression')
  input.value=expr
  const point=get('point'),low=get('low'),high=get('high'),flow=get('flow')
  const label=get('readout'),info=get('guide')
  const num=n=>Number.isFinite(n)?String(+n.toFixed(3)):'—'
  const ctx=canvas.getContext('2d')
  const w=840,h=400,x0=w/2,y0=h/2,sx=80
  function line(x,y,u,v,color,width=1){
    ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(u,v)
    ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke()
  }
  function draw(){
    const yang=get('mode').value==='yang'
    const field=get('mode').value==='field'||yang
    get('yangRow').hidden=!yang
    get('yangFormula').hidden=!yang
    const integral=get('mode').value==='integral'
    get('functionRow').hidden=field
    get('pointRow').hidden=field||integral
    get('areaRow').hidden=!integral
    get('fieldRow').hidden=!field||yang
    canvas.style.cursor=field?'default':'crosshair'
    ctx.clearRect(0,0,w,h)
    label.textContent=''
    if(yang){
      const angle=+get('angle').value,g=+get('coupling').value
      drawInteraction(ctx,angle,g)
      label.textContent='θ = '+angle+'°    g = '+g+'    |g A₁ × A₂| = '+num(g*Math.sin(angle*Math.PI/180))
      info.textContent='Для SU(2) возьмём два единичных вектора потенциала во внутреннем пространстве. Площадь параллелограмма равна sin θ. Умножьте её на g, чтобы получить величину нелинейного члена. Это иллюстрация одного слагаемого, а не решение уравнений поля.'
      return
    }
    let fn
    if(!field){
      try{fn=curve(input.value)}catch(e){info.textContent=e.message;return}
    }
    const at=+point.value,left=+low.value,right=+high.value,k=+flow.value
    const values=field?[]:Array.from({length:w+1},(_,i)=>fn((i-x0)/sx))
    const sorted=values.map(Math.abs).filter(Number.isFinite).sort((a,b)=>a-b)
    const range=field?2.5:Math.max(1.4,(sorted[Math.floor(.97*sorted.length)]||1)*1.2)
    const sy=y0/range
    const X=x=>x0+x*sx,Y=y=>y0-y*sy
    ctx.font='14px ui-monospace, monospace';ctx.fillStyle='#829fa9'
    const grid='#1a323c',axis='#50636d',mint='#65e7c8',gold='#ffc97a'
    for(let i=-5;i<=5;i++){
      line(X(i),0,X(i),h,i?grid:axis)
      if(i)ctx.fillText(i,X(i)+4,y0+18)
    }
    const tick=10**Math.floor(Math.log10(range))
    const gap=range/tick<2?tick/2:range/tick>6?tick*2:tick
    if(gap>0&&Number.isFinite(range))for(let i=-Math.min(10,Math.floor(range/gap));i<=Math.min(10,Math.floor(range/gap));i++){
      const v=i*gap
      line(0,Y(v),w,Y(v),i?grid:axis)
      if(i)ctx.fillText(num(v),x0+7,Y(v)-5)
    }
    if(field){
      for(let j=-5;j<=5;j++)for(let i=-11;i<=11;i++){
        const x=i*.44,y=j*.44
        const u=-y+k*x,v=x+k*y
        const a=X(x),b=Y(y),t=Math.atan2(-v,u)
        if(!i&&!j)continue
        const L=11+Math.min(13,Math.hypot(u,v)*2.2)
        const ex=a+Math.cos(t)*L/2,ey=b+Math.sin(t)*L/2
        const color='hsl('+(166+Math.min(55,Math.hypot(u,v)*10))+' 76% 67%)'
        line(a*2-ex,b*2-ey,ex,ey,color,2)
        for(const d of [-.55,.55])line(ex,ey,ex-6*Math.cos(t+d),ey-6*Math.sin(t+d),color,2)
      }
      label.textContent='k = '+num(k)+'    ·    div F = '+num(2*k)
      info.textContent='Поле F(x,y) = (−y + kx, x + ky). '+(k===0?'Чистое вращение.':k<0?'Поток закручивается к центру.':'Поток расходится от центра.')+' Меняйте k, чтобы увидеть вклад радиального движения.'
      return
    }
    if(integral){
      const a=Math.min(left,right),b=Math.max(left,right)
      let sum=0,ok=true
      for(let i=0;i<=800;i++){
        const x=a+(b-a)*i/800,v=fn(x)
        if(!Number.isFinite(v)||Math.abs(v)>100*range){ok=false;continue}
        sum+=(i===0||i===800?1:i%2?4:2)*v
        line(X(x),y0,X(x),Y(v),v>=0?'#2eaa952a':'#ffa65433',1.4)
      }
      for(const x of [a,b])line(X(x),0,X(x),h,gold,1.4)
      label.textContent='a = '+num(left)+'     b = '+num(right)+'     ∫ ≈ '+(ok?num(sum*(right-left)/2400):'—')
      info.textContent=ok?'При a < b зелёная область добавляет площадь, оранжевая вычитает. Численная оценка для непрерывной функции.':'Проверьте область определения и разрывы на отрезке.'
    }
    for(let i=1;i<=w;i++){
      const a=Y(values[i-1]),b=Y(values[i])
      if(Number.isFinite(a+b)&&Math.abs(b-a)<h)line(i-1,a,i,b,mint,3)
    }
    if(!integral){
      const y=fn(at),dx=1e-5,l=(y-fn(at-dx))/dx,r=(fn(at+dx)-y)/dx
      const slope=Math.abs(l-r)<.001*(1+Math.abs(l+r))?(l+r)/2:NaN
      if(Number.isFinite(y)){
        if(Number.isFinite(slope))line(0,Y(y+slope*(-x0/sx-at)),w,Y(y+slope*(x0/sx-at)),gold,2)
        line(X(at),y0,X(at),Y(y),'#b9d4e0',1)
        ctx.beginPath();ctx.arc(X(at),Y(y),6,0,Math.PI*2);ctx.fillStyle=gold;ctx.fill()
      }
      label.textContent='x = '+num(at)+'    f(x) = '+num(y)+'    f′(x) ≈ '+num(slope)
      info.textContent='Перетяните точку по графику. Наклон золотой касательной даёт производную в этой точке. Значения вычислены приближённо.'
    }
  }
  get('mode').value=mode
  for(const control of [input,point,low,high,flow,get('angle'),get('coupling'),get('mode')])control.oninput=draw
  for(const button of dialog.querySelectorAll('[data-fn]'))button.onclick=()=>{input.value=button.dataset.fn;draw()}
  const move=e=>{
    if(get('mode').value!=='slope')return
    const b=canvas.getBoundingClientRect()
    point.value=((e.clientX-b.left)*w/b.width-x0)/sx
    draw()
  }
  canvas.onpointerdown=e=>{canvas.setPointerCapture(e.pointerId);move(e)}
  canvas.onpointermove=e=>{if(canvas.hasPointerCapture(e.pointerId))move(e)}
  get('askGraph').onclick=()=>{
    get('input').value='Объясни эту визуализацию простыми словами. '+(get('mode').value==='yang'?'Нелинейное слагаемое Янга — Миллса для SU(2), единичные векторы':get('mode').value==='field'?'F(x,y)=(-y+kx,x+ky)':'f(x) = '+input.value)+'. '+label.textContent
    dialog.close()
    get('input').focus()
  }
  draw()
  dialog.showModal()
}
if(typeof module!=='undefined')module.exports={curve}
