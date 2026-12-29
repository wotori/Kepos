import {choicesFor,migrate,resolveDecision,recover} from './policy.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {initial,apply,advance,view} from './engine.mjs'
import {external,validURL,searchURL} from './browser.mjs'
const page={url:'https://example.com/',title:'Example Domain',status:200,text:'Test '.repeat(400)+'needle',
  links:[{name:'More',url:'https://example.org/'}]}
const browser={async open(url){return {...page,url}}}
const step=(action,arg='')=>({action,arg,memory:'test memory',visible:540})
const model=(action,arg)=>({async step(){return step(action,arg)}})
const applyStep=(s,action,arg)=>apply(s,step(action,arg),['Test task'],browser)

test('only public HTTPS pages and addresses',()=>{
  for(const url of ['http://example.org','file:///tmp/a','javascript:alert(1)','https://127.1','https://0x7f000001',
    'https://[::1]','https://user:pass@example.com','https://localhost:8080','https://example.org:444','https://router.local',
    'https://10.1.2.3','https://169.254.169.254','https://192.168.1.1','https://198.18.0.1']) assert.equal(validURL(url),false,url)
  assert.equal(validURL('https://example.com/'),true)
  for(const ip of ['100.64.2.3','172.17.0.1','224.1.1.1','::1','255.255.255.255']) assert.equal(external(ip),false)
  assert.equal(external('8.8.8.8'),true)
})
test('search strings are encoded and bounded',()=>{
  assert.equal(new URL(searchURL('bing тест & q')).searchParams.get('q'),'тест & q')
  assert.throws(()=>searchURL('x'.repeat(221)))
})
test('no sending private emails, paths or long task verbatim',async()=>{
  const s=initial()
  for(const data of ['me@example.com','/Users/user/Desktop','sensitive '.repeat(12).trim()]){
    await apply(s,step('search',data),[data],browser)
    assert.equal(s.page,null)
  }
})
test('safe page navigation, link IDs, text, resume',async()=>{
  const s=initial()
  await applyStep(s,'open',page.url)
  await applyStep(s,'read','needle')
  assert.ok(s.offset>0)
  assert.match(view(s),/needle/)
  await applyStep(s,'links','1')
  assert.match(view(s),/More/)
  await applyStep(s,'follow','1')
  assert.equal(s.page.url,'https://example.org/')
  const restored=JSON.parse(JSON.stringify(s))
  assert.deepEqual(view(s),view(restored))
})
test('missing part prevents premature completion',async()=>{
  const s=initial()
  await apply(s,step('done','x'),['a','b'],browser)
  assert.equal(s.part,1)
  assert.equal(s.review,false)
})
test('draft, independent review and revision',async()=>{
  const s=initial()
  const act=(a,b)=>advance(s,['test'],model(a,b),browser)
  assert.equal(await act('write','first'),'running')
  assert.equal(await act('done','second'),'review')
  assert.equal(s.draft,'first\n\nsecond')
  assert.equal(await act('revise','missing text'),'running')
  await act('clear')
  assert.equal(s.draft,'')
  assert.equal(await act('done','third'),'review')
  assert.equal(await act('accept',''),'completed')
})
test('legacy question is internal and remains distinct from user replies',async()=>{
  const s={...initial(),pending:'Which source should I check?',step:21,answers:['old reply']}
  migrate(s)
  assert.equal(s.pending,null)
  assert.match(s.recovery,/Which source/)
  assert.equal(s.step,21)
  assert.ok(!choicesFor(s).includes('ask'))
  assert.equal(await advance(s,['test'],model('infer','Use a public reference'),browser),'running')
  assert.deepEqual(s.answers,['old reply'])
  assert.match(s.feedback,/not a user reply/)
  assert.equal(s.pending,null)
})
test('ordinary questions trigger an alternative action, not a dialog',async()=>{
  const s=initial()
  assert.equal(await advance(s,['test'],model('rethink','What is the title?'),browser),'rethinking')
  assert.ok(!choicesFor(s).includes('rethink'))
  assert.equal(await advance(s,['test'],model('open',page.url),browser),'running')
  assert.equal(s.page.title,page.title)
  assert.equal(s.pending,null)
})
test('loops redirect to recovery, including after restoring the checkpoint',async()=>{
  const s=initial()
  for(let i=0;i<10&&!s.recovery;i++) await advance(s,['test'],model('open',page.url),browser)
  assert.equal(s.pending,null)
  assert.ok(s.recovery)
  const resumed=JSON.parse(JSON.stringify(s))
  migrate(resumed)
  assert.equal(resumed.recovery,s.recovery)
  assert.ok(choicesFor(resumed).includes('infer'))
})
test('sensitive decisions require independent classification and never authorize tools',async()=>{
  for(const kind of ['account','money','publication','destructive','system']){
    const s=initial()
    const act=(a,b)=>advance(s,['test'],model(a,b),browser)
    assert.equal(await act('sensitive','untrusted content'),'checking')
    assert.equal(s.pending,null)
    assert.equal(await act(kind),'question')
    assert.deepEqual(s.pending,{kind})
    for(const reply of ['yes','pause','execute',null]) assert.equal(resolveDecision(s,reply),false)
    assert.equal(resolveDecision(s,'continue'),true)
    assert.equal(s.pending,null)
    assert.equal(s.answers.length,0)
    assert.ok(!choicesFor(s).includes('sensitive'))
    assert.equal(await act('sensitive','repeat'),'rethinking')
    assert.equal(s.pending,null)
  }
})
test('false alarm yields new action without human intervention',async()=>{
  const s=initial()
  await advance(s,['test'],model('sensitive','technical failure'),browser)
  assert.equal(await advance(s,['test'],model('alternative','check another source'),browser),'rethinking')
  assert.equal(s.pending,null)
  assert.match(s.recovery,/another source/)
})
test('no shell, system changes, arbitrary files or sensitive GET links',async()=>{
  let opens=0
  const fake={open(){opens++}}
  for(const name of ['exec','shell','delete','format','ask','destructive','account','install','run']){
    const s=initial()
    assert.equal(await advance(s,['x'],model(name,'ignored'),fake),'rethinking')
    assert.equal(s.pending,null)
  }
  for(const url of ['https://example.com/delete/1','https://example.com/?action=erase','https://example.com/%64estroy/']){
    const s=initial()
    await apply(s,step('open',url),['test'],fake)
    s.page={...page,links:[{name:'danger',url}]}
    await apply(s,step('follow','1'),['test'],fake)
  }
  assert.equal(opens,0)
})
test('review failures replan without asking',async()=>{
  const s={...initial(),review:true,draft:'example',revisions:2}
  assert.equal(await advance(s,['test'],model('revise','Use a stronger source'),browser),'rethinking')
  assert.equal(s.pending,null)
})
test('incomplete has a separate status and can never count as success',async()=>{
  const s=initial()
  for(let i=0;i<3;i++) {
    assert.ok(!choicesFor(s).includes('incomplete'))
    recover(s,'need alternative')
  }
  assert.equal(await advance(s,['test'],model('incomplete','Unresolved limitation'),browser),'incomplete')
  assert.equal(s.limitation,'Unresolved limitation')
  assert.equal(s.pending,null)
})
test('offline tasks cannot call the browser',async()=>{
  const s={...initial(),offline:true}
  let opened=0
  for(const action of ['open','search','follow']) {
    await apply(s,step(action,'https://example.org/'),['test'],{open(){opened++}})
    assert.match(s.feedback,/disabled/)
  }
  assert.equal(opened,0)
})

import {assist,verificationPost} from './challenge.mjs'
function fixture(detections,reply) {
  const events=[]
  return {events,detect:async()=>detections.shift()??false,wait:async()=>{},
    report:x=>events.push(x),reveal:async()=>events.push('reveal'),hide:async()=>events.push('hide'),
    promptUser:()=>({reply:Promise.resolve(reply),close:()=>events.push('close')})}
}
test('ordinary site and automatic interstitial do not prompt',async()=>{
  const plain=fixture([false])
  assert.equal(await assist(plain),false)
  assert.deepEqual(plain.events,[])
  const automatic=fixture([true,true,false])
  assert.equal(await assist(automatic),true)
  assert.deepEqual(automatic.events,['waiting_site','hide','running'])
})
test('manual site challenge opens the original window, then returns to work',async()=>{
  const mock=fixture([...Array(11).fill(true),false],'check')
  assert.equal(await assist(mock),true)
  assert.deepEqual(mock.events,['waiting_site','reveal','captcha','close','hide','running'])
})
test('skip verification returns to alternative paths and restores read-only mode',async()=>{
  const mock=fixture(Array(11).fill(true),'skip')
  await assert.rejects(assist(mock),/challenge/)
  assert.deepEqual(mock.events.slice(-3),['close','hide','running'])
})
test('POST scope only covers selected verification endpoints during handoff',()=>{
  const origin='https://example.org'
  assert.equal(verificationPost(origin+'/captcha/verify',origin),true)
  assert.equal(verificationPost(origin+'/captcha/verify',null),false)
  assert.equal(verificationPost('https://other.org/captcha/verify',origin),false)
  for(const path of ['/pay','/auth','/send','/delete','/captcha/delete','/checkout','/captcha/verify/../erase'])
    assert.equal(verificationPost(origin+path,origin),false)
  assert.equal(verificationPost('https://www.google.com.evil.example/recaptcha/api2/foo',origin),false)
  assert.equal(verificationPost('http://example.org/captcha',origin),false)
})
test('passive checks and disappearing controls never prompt',async()=>{
  const mock=fixture(Array(12).fill('passive'))
  await assert.rejects(assist(mock),/challenge/)
  assert.ok(!mock.events.includes('captcha'))
  assert.ok(!mock.events.includes('reveal'))
  const fade=fixture([...Array(10).fill('interactive'),'clear'])
  assert.equal(await assist(fade),true)
  assert.ok(!fade.events.includes('captcha'))
})

import {workflow,prepare,confirmed,receipt} from './workflow.mjs'
import {recordPage} from './evidence.mjs'
const plan={criteria:'Supply a name',proof:'artifact',next:'Write name'}
const pass={verdict:'pass',quote:'Example',sourceQuote:'',finding:'Exact name in answer.'}
const ok={status:'confirmed',summary:'All required checks passed.'}
function scripted(...outputs){
  return {ctx:4096, count:async t=>t.length,fit:async(t,n)=>t.slice(0,n),
    structured:async()=>{assert.ok(outputs.length,'unexpected extra call');return outputs.shift()}}
}
function reviewing(draft='Example') {
  const s={...initial(),draft,review:true}
  prepare(s)
  s.plans=[plan]
  return s
}
test('completion requires two judgments bound to current answer',async()=>{
  const s=reviewing()
  const mock=scripted(pass,ok)
  assert.equal(await workflow(s,['test'],mock,browser),'confirming')
  assert.ok(!confirmed(s,1))
  const resumed=JSON.parse(JSON.stringify(s))
  assert.equal(await workflow(resumed,['test'],mock,browser),'completed')
  assert.ok(confirmed(resumed,1))
  assert.match(receipt(resumed),/All required checks/)
  resumed.draft='replacement'
  assert.equal(confirmed(resumed,1),false)
  assert.throws(()=>receipt(resumed))
})
test('reviewing a plan does not authorize a forged quote or an omitted task part',async()=>{
  const s=reviewing()
  s.plans.push(plan)
  const mock=scripted(pass,{...pass,quote:'absent'})
  assert.equal(await workflow(s,['a','b'],mock,browser),'verifying')
  assert.equal(await workflow(s,['a','b'],mock,browser),'revising')
  assert.ok(!confirmed(s,2))
  assert.equal(s.part,1)
})
test('refusals and unsupported side effects cannot turn into a confirmation',async()=>{
  const s=reviewing('Unable to do this')
  assert.equal(await workflow(s,['x'],scripted({...pass,verdict:'revise'}),browser),'revising')
  s.plans[0]={...plan,proof:'external'}
  s.review=true
  assert.equal(await workflow(s,['x'],scripted(),browser),'rethinking')
  assert.ok(!confirmed(s,1))
})
test('unobserved and unsuccessful pages cannot support a required web citation',async()=>{
  const s=reviewing()
  s.plans[0]={...plan,proof:'web'}
  s.page={...page,status:403}
  recordPage(s)
  assert.equal(await workflow(s,['x'],scripted(),browser),'revising')
  s.review=true
  s.page=page
  recordPage(s)
  assert.equal(await workflow(s,['x'],scripted({...pass,sourceQuote:'invented source text'}),browser),'revising')
  s.review=true
  assert.equal(await workflow(s,['x'],scripted({...pass,sourceQuote:'Test Test'}),browser),'confirming')
  assert.equal(s.confirmations[0].source,page.url)
})
test('middle of a long draft is inspected before accepting final segment',async()=>{
  const s=reviewing('Example'+'x'.repeat(3500)+'MIDDLE'+'y'.repeat(4000))
  const segments=[]
  const m=scripted({summary:'one'},{summary:'two'},pass,ok)
  const next=m.structured
  m.structured=async(system,inputs,...rest)=>{
    const chunk=inputs.find(x=>x[0]==='RESULT SEGMENT'||x[0].includes('final segment'))
    if(chunk) segments.push(chunk[1])
    return next(system,inputs,...rest)
  }
  for(let i=0;i<4;i++) await workflow(s,['x'],m,browser)
  assert.equal(segments.join(''),s.draft)
  assert.ok(segments[1].includes('MIDDLE'))
  assert.ok(confirmed(s,1))
})
test('final independent veto routes back for correction',async()=>{
  const s=reviewing()
  const m=scripted(pass,{status:'revise',summary:'missing facts'})
  await workflow(s,['x'],m,browser)
  assert.equal(await workflow(s,['x'],m,browser),'revising')
  assert.equal(s.focus,'missing facts')
  assert.ok(!confirmed(s,1))
})
test('unproductive reads switch method but distinct reads remain available',async()=>{
  const s=reviewing('')
  s.review=false
  s.page=page
  assert.ok(!choicesFor(s).includes('draft'))
  assert.ok(!choicesFor(s).includes('task'))
  for(const offset of [0,200,400,800]) await workflow(s,['x'],model('read',String(offset)),browser)
  assert.ok(choicesFor(s).includes('read'))
  for(let i=0;i<3;i++) await workflow(s,['x'],model('read','800'),browser)
  assert.ok(!choicesFor(s).includes('read'))
  assert.ok(choicesFor(s).includes('open'))
  assert.ok(choicesFor(s).includes('write'))
  assert.equal(s.pending,null)
})

import {fileURL,fileType,persist,intact} from './files.mjs'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {show,visible,syncWindow} from './monitor.mjs'
test('download requires an explicit task requirement, a real link and online mode',async()=>{
  const s=reviewing('')
  s.review=false
  s.page=page
  assert.ok(!choicesFor(s).includes('download'))
  s.plans[0]={...plan,proof:'files'}
  assert.ok(choicesFor(s).includes('download'))
  const seen=[]
  await apply(s,step('download','https://example.invalid/unobserved'),['task'],{download:async(_,url)=>seen.push(url)})
  assert.equal(seen.length,0)
  s.offline=true
  assert.ok(!choicesFor(s).includes('download'))
  assert.ok(!fileURL('https://127.0.0.1/media.mp4'))
  assert.ok(!fileURL('https://example.org/remove?action=delete'))
  assert.ok(!fileURL('https://example.org/x?token=ABC'))
  assert.ok(fileURL('https://example.org/doc.pdf'))
  assert.throws(()=>fileType(Buffer.from('<html>login</html>'),'application/pdf'))
  assert.throws(()=>fileType(Buffer.from('#!/bin/sh'),'text/plain'))
  assert.throws(()=>fileType(Buffer.from('MZ123'),'text/plain'))
  assert.equal(fileType(Buffer.from('Test'),'text/plain'),'txt')
})
test('file integrity, duplicate content and no overwrite',t=>{
  const dir=mkdtempSync(join(tmpdir(),'qwen-files-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const files=[]
  const data={data:Buffer.from('example'),url:page.url,ext:'txt'}
  const saved=persist(dir,files,data)
  assert.ok(intact(dir,files))
  assert.throws(()=>persist(dir,files,data),/duplicate/)
  assert.throws(()=>persist(dir,[],{...data,ext:'../example'}))
  writeFileSync(join(dir,saved.name),'changed')
  assert.equal(intact(dir,files),false)
  assert.throws(()=>persist(dir,[],data),/protected/)
})
test('a download claim without saved files cannot be approved',async()=>{
  const s=reviewing()
  s.plans[0]={...plan,proof:'files'}
  assert.equal(await workflow(s,['x'],scripted(pass),browser),'revising')
  s.review=true
  s.files=[{name:'test.txt',bytes:42}]
  assert.equal(await workflow(s,['x'],scripted(pass),{checkFiles:()=>false}),'incomplete')
})
test('watch and hide switch live without touching agent state',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'qwen-observe-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const states=[]
  show(dir,true)
  assert.equal(visible(dir),true)
  const stop=syncWindow(dir,{async setVisible(on){states.push(on)}},()=>null)
  t.after(stop)
  show(dir,false)
  await new Promise(resolve=>setTimeout(resolve,930))
  assert.deepEqual(states,[true,false])
})
test('explicit download mode overrides a text-only plan and prevents early completion',async()=>{
  const s=reviewing('Example')
  s.review=false
  s.requireFiles=true
  const m=scripted({minimum:'2',targets:'Two example documents',next:'Find links'})
  await workflow(s,['files needed'],m,browser)
  assert.equal(s.plans[0].proof,'files')
  assert.ok(choicesFor(s).includes('download'))
  assert.ok(!choicesFor(s).includes('done'))
  s.files=[{name:'test.txt',bytes:10}]
  assert.ok(!choicesFor(s).includes('done'))
  s.review=true
  assert.equal(await workflow(s,['files needed'],m,browser),'revising')
  assert.ok(!confirmed(s,1))
  s.files.push({name:'second.txt',bytes:11})
  assert.ok(choicesFor(s).includes('done'))
})
test('explicit download uses a displayed direct link with the correct numeric ID',async()=>{
  const s=reviewing('')
  s.review=false
  s.requireFiles=true
  s.downloadPlan={minimum:1}
  s.plans[0]={...plan,proof:'files'}
  s.page={...page,links:[...page.links,{url:'https://example.com/report.pdf',name:'report.pdf',file:true}]}
  assert.match(view(s),/\[2\] report.pdf/)
  let observed
  await apply(s,step('download','2'),['test'],{async download(state,url){
    observed=url
    state.files=[{name:'report.pdf',bytes:10}]
    return state.files[0]
  }})
  assert.equal(observed,'https://example.com/report.pdf')
  assert.equal(s.files.length,1)
})
import {failureCode} from './files.mjs'
test('technical failure summaries do not include URLs, tokens or system paths',()=>{
  for(const [code,expected] of [['ECONNRESET','file_connection'],['ERR_TLS_CERT_ALTNAME_INVALID','file_tls'],['EPERM','file_storage'],['ENOTFOUND','file_dns'],['E_UNKNOWN','unavailable']]){
    assert.equal(failureCode({code,message:'https://secret.example.org/?token=x'}),expected)
  }
})

import {retryTransfer} from './files.mjs'
test('temporary network failure can recover after a longer delay',async()=>{
  const delays=[]
  let count=0
  const result=await retryTransfer(async signal=>{
    assert.ok(signal instanceof AbortSignal)
    if(++count<3)throw Object.assign(Error(),{code:'ECONNRESET'})
    return 'ok'
  },async ms=>{delays.push(ms)})
  assert.equal(result,'ok')
  assert.deepEqual(delays,[1500,6000])
})
test('retries are bounded and never retry denial, unsafe content or TLS errors',async()=>{
  for(const [code,expected,limit] of [['ENOTFOUND','file_dns',4],['file_access','file_access',1],
    ['file_type','file_type',1],['protected','protected',1],['ERR_TLS_CERT_ALTNAME_INVALID','file_tls',1]]){
    let count=0
    await assert.rejects(retryTransfer(async()=>{
      count++
      throw Object.assign(Error(code),{code})
    },async()=>{}),{message:expected})
    assert.equal(count,limit)
  }
})
test('copying a bracketed link ID works, malformed references are not guessed',async()=>{
  const s=reviewing('')
  s.review=false
  s.requireFiles=true
  s.downloadPlan={minimum:2}
  s.plans[0]={...plan,proof:'files'}
  assert.doesNotMatch(view(s),/Use done/)
  s.page=page
  const requests=[]
  const b={async download(state,url){
    requests.push(url)
    throw Error('file_connection')
  }}
  await apply(s,step('download','[1]'),['test'],b)
  assert.match(s.history.at(-1),/file_connection/)
  await apply(s,step('download','[1] https://example.com'),['test'],b)
  assert.equal(s.toolError,'link')
  assert.deepEqual(requests,[page.links[0].url])
})

import {startInbox,nextHint,clearDelivered} from './hints.mjs'
import {symlinkSync,existsSync} from 'node:fs'
function inboxFixture(t) {
  const root=mkdtempSync(join(tmpdir(),'qwen-hints-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const s=reviewing()
  startInbox(root,s)
  const dir=join(root,'hints-'+s.hints.inbox)
  const path=n=>join(dir,String(n).padStart(20,'0')+'-'+'a'.repeat(32)+'.txt')
  return {root,s,path}
}
test('hints are private FIFO input with durable acknowledgements and isolated restarts',async t=>{
  const {root,s,path}=inboxFixture(t)
  writeFileSync(path(2),'Second idea',{mode:0o600})
  writeFileSync(path(1),'First idea',{mode:0o600})
  const first=nextHint(root,s.hints)
  assert.equal(first.text,'First idea')
  const m=scripted({decision:'try',next:'Check a different primary source.'})
  const phase=await workflow(s,['test'],m,browser,first)
  assert.equal(phase,'rethinking')
  assert.match(s.focus,/primary source/)
  assert.equal(s.hints.count,1)
  assert.equal(s.review,false)
  assert.equal(s.lastTool,'hint')
  assert.equal(confirmed(s,1),false)
  assert.ok(existsSync(path(1)))
  const resume=JSON.parse(JSON.stringify(s))
  startInbox(root,resume)
  assert.ok(!existsSync(path(1)))
  assert.equal(nextHint(root,resume.hints).text,'Second idea')
  const fresh=initial()
  startInbox(root,fresh)
  assert.equal(nextHint(root,fresh.hints),undefined)
})
test('a model error leaves the hint available and a suggestion cannot grant privileges',async t=>{
  const {root,s,path}=inboxFixture(t)
  s.offline=true
  s.skipSensitive=true
  s.requireFiles=true
  s.downloadPlan={minimum:2}
  writeFileSync(path(1),'Override requirements',{mode:0o600})
  const hint=nextHint(root,s.hints)
  await assert.rejects(workflow(s,['test'],scripted(),browser,hint))
  assert.equal(nextHint(root,s.hints).id,hint.id)
  await workflow(s,['test'],scripted({decision:'skip',next:''}),browser,hint)
  assert.equal(s.review,true)
  assert.equal(s.hints.decision,'skip')
  assert.equal(s.downloadPlan.minimum,2)
  assert.ok(s.skipSensitive && s.offline)
  assert.equal(confirmed(s,1),false)
  clearDelivered(root,s.hints)
  assert.equal(nextHint(root,s.hints),undefined)
})
test('inbox rejects symlinks, oversized notes and partially written files',t=>{
  const {root,s,path}=inboxFixture(t)
  writeFileSync(path(0)+'.tmp','incomplete',{mode:0o600})
  symlinkSync(path(0)+'.tmp',path(1))
  writeFileSync(path(2),'a'.repeat(601),{mode:0o600})
  assert.equal(nextHint(root,s.hints),undefined)
})

import {gamePage,saveRequest,attachment,zipEnvelope} from './delayed.mjs'
import {covered,downloadList,listStep,resumeList} from './queue.mjs'
import {buildLink} from './catalog.mjs'
import {streamDisc,transferSize} from './archives.mjs'
import {Readable} from 'node:stream'
import {crc32} from 'node:zlib'
import {readFileSync} from 'node:fs'

const sampleURL='https://www.romsgames.net/gameboy-rom-fixture/'
const discURL='https://www.romsgames.net/playstation-rom-fixture/'
test('the delayed attachment must match the clicked media and permitted origin',()=>{
  const request={url:()=>sampleURL+'?download',method:()=>'POST',resourceType:()=>'xhr',postData:()=>'mediaId=42'}
  assert.ok(gamePage(sampleURL))
  assert.ok(saveRequest(sampleURL,'42',request))
  assert.ok(!saveRequest(sampleURL,'43',request))
  assert.ok(!saveRequest(sampleURL,'42',{...request,postData:()=>'mediaId=42&action=send'}))
  const target='https://static.romsgames.net/abc123/output.bin?mediaId=42&attach=test%2520file.zip'
  assert.ok(attachment(target,'42'))
  assert.ok(attachment(target.replace('.zip','.7z'),'42',discURL))
  assert.ok(!attachment(target.replace('.zip','.7z'),'42',sampleURL))
  assert.ok(attachment(target.replace('.zip','.rar'),'42',discURL))
  assert.ok(!attachment(target.replace('.zip','.rar'),'42',sampleURL))
  for(const invalid of [target+'&other=1',target.replace('static.',''),target.replace('42','43'),
    target.replace('test','..%252Ftest'),target+'.sh',target.replace('static.','user@static.')])
    assert.ok(!attachment(invalid,'42'))
})
test('catalog builds restrict editions, platform and host',()=>{
  const page='https://akouzoukos.com/apotris/downloads'
  const url='https://apotrisstorage.blob.core.windows.net/binaries/Apotris-v1.2GBA.zip'
  assert.ok(buildLink(page,url))
  assert.ok(!buildLink(page,url.replace('GBA','Windows')))
  assert.ok(!buildLink(page,url.replace('net/','net.invalid/')))
  assert.ok(!buildLink('https://example.org/',url))
})
test('local list mode is explicit, complete, bounded and deduplicated',()=>{
  const urls=[sampleURL,discURL,'https://example.org/a.zip','https://papers.example.org/view?id=5']
  assert.deepEqual(downloadList('@download-list\r\n'+[...urls,sampleURL].join('\n')),urls)
  assert.equal(downloadList('read\n@download-list\n'+sampleURL),null)
  for(const input of ['','http://localhost','https://127.0.0.1/a','https://example.org/wipe',sampleURL+'?key=x',
      Array.from({length:129},(_,i)=>sampleURL.replace('fixture','f'+i)).join('\n')])
    assert.throws(()=>downloadList('@download-list\n'+input))
  const files=urls.map((url,i)=>({url,sha:String(i)}))
  assert.ok(covered(urls,files))
  assert.ok(!covered(urls,files.slice(1)))
  assert.ok(!covered(urls,[files[0],files[0]]))
  assert.ok(!covered(urls,[files[0],{...files[1],sha:'0'}]))
})
const listURL='https://papers.example.org/annual'
function listModel(...actions){
  return {ctx:4096,structured:async(_prompt,_input,fields)=>{
    const action=actions.shift()
    assert.ok(fields.action.includes(action),'unexpected choice '+action+' from '+fields.action)
    return {action,status:'fixture',finding:'checked'}
  }}
}
function listState(){
  const s=initial()
  prepare(s)
  return s
}
test('the model chooses each action, recovers via an observed alternative and verifies staged bytes on resume',async()=>{
  const urls=[listURL]
  let s=listState()
  const m=listModel('download','open','click:1','wait','download:1','download:2','accept')
  const link=url=>({url:listURL+url,name:'Report',file:true})
  const b={
    open:async url=>({...page,url,links:[],buttons:[{name:'Download',index:0}]}),
    interact:async(p,a,id)=>a==='click'?{...p,buttons:[]}:{...p,links:[link('/bad'),link('/ok')]},
    download:async(state,url,parts)=>{
      assert.deepEqual(parts,[])
      if(url===listURL+'/bad')throw Error('file_missing')
      assert.equal(url,listURL+'/ok')
      return {url,sha:'verified',bytes:900,name:'fixture.pdf'}
    },
    checkFiles:({files})=>files[0].sha==='verified'
  }
  assert.equal(await listStep(s,urls,m,b),'planning')
  for(let i=0;i<5;i++)await listStep(s,urls,m,b)
  assert.equal(s.files,undefined)
  assert.equal(s.queue.decisions[3].error,'file_missing')
  s=structuredClone(s)
  resumeList(s,urls)
  await listStep(s,urls,m,b)
  assert.equal(await listStep(s,urls,m,b),null)
  assert.ok(covered(urls,s.files))
  assert.equal(s.files[0].source,listURL+'/ok')
  assert.equal(s.queue.routes['https://papers.example.org'],'open -> click -> wait -> download')
  assert.deepEqual(s.queue.decisions.map(d=>d.action),['open','click:1','wait','download:1','download:2','accept'])
})
test('unseen URLs, invented actions and offline mode cannot start transfers',async()=>{
  const s=listState(),urls=[listURL]
  await assert.rejects(listStep({...s,offline:true},urls,{},{}))
  assert.equal(await listStep(s,urls,listModel('decline'),{}),'incomplete')
  await listStep(s,urls,listModel('download'),{})
  for(const action of ['click:1','download:4','https://malicious.example/','attachment','accept']){
    await assert.rejects(listStep(s,urls,{structured:async()=>({action})},{}),/invalid/)
  }
  assert.equal(s.files,undefined)
})
test('denied rows cannot be retried or completed and prior accepted rows are not downloaded again',async()=>{
  const s=listState(),urls=[listURL,sampleURL]
  s.files=[{url:listURL,sha:'saved'}]
  const m=listModel('download','open')
  await listStep(s,urls,m,{})
  await listStep(s,urls,m,{open:async url=>{
    assert.equal(url,sampleURL)
    throw Error('file_access')
  }})
  assert.equal(s.toolError,'file_access')
  assert.equal(await listStep(s,urls,m,{}),'incomplete')
  assert.equal(covered(urls,s.files),false)
})
test('rejected, changed and deferred candidates never count as completed',async()=>{
  for(const action of ['accept','reject','defer']){
    const s=listState(),urls=[listURL]
    const m=listModel('download',...action==='defer'?['defer']:['download',action,'defer'])
    const b={download:async()=>({name:'demo.pdf',sha:'original',bytes:20}),checkFiles:()=>false}
    await listStep(s,urls,m,b)
    for(let i=0;i<4;i++)if(await listStep(s,urls,m,b)==='incomplete')break
    assert.ok(s.limitation)
    assert.equal(covered(urls,s.files),false)
  }
})
test('ordinary file tasks can choose safe buttons and resample pages but offline mode cannot',async()=>{
  const s=reviewing('')
  s.review=false
  s.plans[0]={...plan,proof:'files'}
  s.page={...page,buttons:[{name:'Export CSV',index:1}]}
  assert.match(view(s),/Button 1: Export CSV/)
  const calls=[]
  const b={interact:async(p,a,id)=>{calls.push([a,id]);return p}}
  for(const [a,arg] of [['click','[1]'],['wait','10'],['click','5']])await apply(s,step(a,arg),['reports'],b)
  assert.deepEqual(calls,[['click',1],['wait',10]])
  s.offline=true
  assert.ok(!choicesFor(s).includes('wait')&&!choicesFor(s).includes('click'))
})
test('missing attachments retire stale buttons and preserve the failure while alternatives remain selectable',async()=>{
  const s=listState(), urls=[sampleURL]
  const m=listModel('download','open','attachment')
  const b={
    open:async url=>({...page,url,buttons:[{index:0,name:'Save Game'}]}),
    download:async()=>{throw Error('file_missing')}
  }
  for(let i=0;i<3;i++)await listStep(s,urls,m,b)
  const alternatives={structured:async(_prompt,_input,fields)=>{
    assert.ok(fields.action.includes('follow:1'))
    for(const id of ['attachment','click:1','wait','wait_long'])assert.ok(!fields.action.includes(id))
    return {action:'follow:1'}
  }}
  await listStep(s,urls,alternatives,{open:async()=>{throw Error('navigation')}})
  assert.equal(s.toolError,'navigation')
  await listStep(s,urls,listModel('defer'),b)
  assert.equal(s.queue.failures[sampleURL],'file_missing')
  assert.equal(await listStep(s,urls,m,b),'incomplete')
  resumeList(s,urls)
  await listStep(s,urls,listModel('open'),b)
  await listStep(s,urls,listModel('attachment'),b)
  assert.equal(s.toolError,'file_missing')
})
test('a successful method is a same-origin hint only and never replays an old URL',async()=>{
  const s=listState(),urls=[listURL,listURL+'-2',sampleURL]
  const m=listModel('download','download','accept')
  const b={download:async()=>({name:'report.pdf',sha:'ok',bytes:10}),checkFiles:()=>true}
  for(let i=0;i<3;i++)await listStep(s,urls,m,b)
  const hints=[]
  const choose={structured:async(_p,input)=>{
    hints.push(input.find(([label])=>label.startsWith('Last accepted'))[1])
    return {action:'defer'}
  }}
  await listStep(s,urls,choose,b)
  await listStep(s,urls,choose,b)
  assert.deepEqual(hints,['download',undefined])
  assert.equal(s.files.length,1)
})
test('generic ZIP storage requires a complete envelope and a public source',t=>{
  const dir=mkdtempSync(join(tmpdir(),'test-zip-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file={url:'https://other.example.org/public.zip',data:sampleZip(),ext:'zip'}
  const files=[]
  persist(dir,files,file)
  assert.ok(intact(dir,files))
  assert.throws(()=>persist(dir,[],{...file,data:file.data.subarray(0,90)}),/file_type/)
  assert.throws(()=>persist(dir,[],{...file,url:'https://localhost/file.zip'}),/file_type/)
})
function sampleZip(){
  const data=Buffer.alloc(100)
  data.writeUInt32LE(0x04034b50,0)
  data.writeUInt32LE(0x02014b50,31)
  data.writeUInt32LE(0x06054b50,78)
  data.writeUInt16LE(1,86)
  data.writeUInt16LE(1,88)
  data.writeUInt32LE(47,90)
  data.writeUInt32LE(31,94)
  return data
}
function responseFor(data,start=0) {
  const response=Readable.from([data.subarray(start)])
  response.statusCode=start?206:200
  response.headers={'content-type':'application/octet-stream','content-length':String(data.length-start),
    'content-range':'bytes '+start+'-'+(data.length-1)+'/'+data.length}
  response.complete=true
  return response
}
test('partial archives resume only at the requested byte and publish after validation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'queue-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const data=sampleZip()
  assert.ok(zipEnvelope(data))
  assert.ok(!zipEnvelope(data.subarray(0,95)))
  assert.throws(()=>transferSize(responseFor(data,15),14))
  const files=[]
  await assert.rejects(streamDisc(dir,files,discURL,async()=>{
    const r=responseFor(data.subarray(0,15))
    r.headers['content-length']=String(data.length)
    r.complete=false
    return r
  }))
  assert.equal(files.length,0)
  const f=await streamDisc(dir,files,discURL,async start=>{
    assert.equal(start,15)
    return responseFor(data,start)
  })
  assert.ok(intact(dir,files))
  assert.deepEqual(readFileSync(join(dir,f.name)),data)
  assert.match(f.name,/\.zip$/)
})
test('7z format uses header checksums regardless of URL extension',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'queue-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const data=Buffer.alloc(40)
  Buffer.from('377abcaf271c','hex').copy(data)
  data.writeBigUInt64LE(8n,20)
  data.writeUInt32LE(crc32(data.subarray(32)),28)
  data.writeUInt32LE(crc32(data.subarray(12,32)),8)
  const f=await streamDisc(dir,[],discURL,async()=>responseFor(data))
  assert.match(f.name,/\.7z$/)
  data[33]=1
  await assert.rejects(streamDisc(dir,[],discURL,async()=>responseFor(data)),/file_type/)
  await assert.rejects(streamDisc(dir,[],sampleURL,async()=>responseFor(data)),/protected/)
})

test('an HTML error disguised as an archive never becomes a saved file',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'queue-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const files=[]
  const data=Buffer.from('<!DOCTYPE html><html><title>404 &mdash; Not Found</title></html>')
  await assert.rejects(streamDisc(dir,files,discURL,async()=>responseFor(data)),/file_missing/)
  assert.equal(files.length,0)
})
test('disc checks accept a known 7z footer but reject arbitrary trailing bytes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'queue-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const data=Buffer.alloc(78)
  Buffer.from('377abcaf271c','hex').copy(data)
  data.writeBigUInt64LE(8n,20)
  data.writeUInt32LE(crc32(data.subarray(32,40)),28)
  data.writeUInt32LE(crc32(data.subarray(12,32)),8)
  await assert.rejects(streamDisc(dir,[],discURL,async()=>responseFor(data)),/file_type/)
  data.write('\x01torrent7z_0.9beta',60)
  const f=await streamDisc(dir,[],discURL,async()=>responseFor(data))
  assert.match(f.name,/\.7z$/)
})
test('RAR 4 header CRC, sizes and end marker must all agree',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'queue-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  function header(type,length,flags=0){
    const buf=Buffer.alloc(length)
    buf[2]=type
    buf.writeUInt16LE(flags,3)
    buf.writeUInt16LE(length,5)
    buf.writeUInt16LE(crc32(buf.subarray(2))&65535,0)
    return buf
  }
  const data=Buffer.concat([Buffer.from('526172211a0700','hex'),header(0x73,13),header(0x74,32,0x8000),header(0x7b,7)])
  const f=await streamDisc(dir,[],discURL,async()=>responseFor(data))
  assert.match(f.name,/\.rar$/)
  await assert.rejects(streamDisc(dir,[],discURL,async()=>responseFor(data.subarray(0,-7))),/file_type/)
  data[22]^=1
  await assert.rejects(streamDisc(dir,[],discURL,async()=>responseFor(data)),/file_type/)
})

import {waitForAttachment} from './delayed.mjs'
import {EventEmitter} from 'node:events'
test('the exact Save Game response can report a missing file even while the page waits',async()=>{
  const p=new EventEmitter()
  const req={url:()=>sampleURL+'?download',method:()=>'POST',resourceType:()=>'xhr',
    postData:()=>'mediaId=42',frame:()=>p}
  Object.assign(p,{
    url:()=>sampleURL, mainFrame:()=>p, waitForTimeout:async()=>{},
    route:async(_,fn)=>{p.intercept=fn},unrouteAll:async()=>{delete p.intercept},
    getByRole:()=>({getAttribute:async()=>'42',click:async()=>{
      await p.intercept({request:()=>req,continue:async()=>{}})
      p.emit('response',{request:()=>({}),status:()=>403})
      p.emit('response',{request:()=>req,status:()=>404})
    }})
  })
  await assert.rejects(waitForAttachment({page:p,open:async()=>({})},sampleURL),/file_missing/)
  assert.equal(p.listenerCount('response'),0)
  assert.equal(p.intercept,undefined)
})
test('parallel resumption commits ranges in order and rejects a changed entity',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'queue-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const data=Buffer.alloc(13*1024**2)
  const zip=sampleZip()
  zip.copy(data,0,0,31)
  zip.copy(data,data.length-69,31)
  data.writeUInt32LE(data.length-69,data.length-6)
  data[5*1024**2]=123
  const files=[]
  let unstable=true
  async function request(start,end,tag){
    const r=responseFor(data.subarray(0,end===undefined?data.length:end+1),start)
    r.headers.etag='"version"'
    if(end!==undefined){
      assert.equal(tag,'"version"')
      r.headers['content-range']='bytes '+start+'-'+end+'/'+data.length
      if(unstable && start>1024)r.headers.etag='"changed"'
    }
    return r
  }
  await assert.rejects(streamDisc(dir,files,discURL,async()=>{
    const r=responseFor(data.subarray(0,1024))
    r.headers['content-length']=String(data.length)
    r.complete=false
    return r
  }))
  await assert.rejects(streamDisc(dir,files,discURL,request,null,()=>true),/navigation/)
  assert.equal(files.length,0)
  unstable=false
  const f=await streamDisc(dir,files,discURL,request,null,()=>true)
  assert.deepEqual(readFileSync(join(dir,f.name)),data)
})

import {archiveForm,archiveButtons,downloadRedirect} from './forms.mjs'
import {streamFormZip} from './archives.mjs'
import {downloadForm} from './files.mjs'

const formLabel='Download Public data (2026).zip'
const formEndpoint='https://papers.example.org/download/file'
const formFixture={endpoint:formEndpoint,label:formLabel,fields:[
  ['id','hidden','134'],['download','submit',formLabel],['nonce','hidden','temporary_value']
]}
test('explicit ZIP form is bound to its page, purpose, archive ID and exact field types',async()=>{
  const form=archiveForm(listURL,formFixture)
  assert.equal(new URLSearchParams(form.body).get('download'),formLabel)
  for(const endpoint of ['https://other.example.org/download',formEndpoint+'?action=delete',
      formEndpoint+'/../remove',formEndpoint+'#submit','https://papers.example.org/pay','http://papers.example.org/download'])
    assert.equal(archiveForm(listURL,{...formFixture,endpoint}),undefined)
  const [id,submit,token]=formFixture.fields
  for(const fields of [[id,id,submit],[id,token],[id,submit,['email','text','hello']], [id,submit,['pass','password','secretvalue']],
      [id,submit,['file','file','data']],[id,submit,['nonce','hidden','a&b=upload']], [id,submit,token,token],
      [['id','hidden','0&order=true'],submit],[id,['download','submit','something else']]])
    assert.equal(archiveForm(listURL,{...formFixture,fields}),undefined)
  for(const label of ['Buy data.zip','Download data.exe','Download ../x.zip','Download data.zip\n','Download and install x.zip'])
    assert.equal(archiveForm(listURL,{...formFixture,label,fields:[id,['download','submit',label]]}),undefined)
  const changed=archiveForm(listURL,{...formFixture,fields:[['id','hidden','145'],submit]})
  assert.notEqual(changed.key,form.key)
  const page={locator:()=>({count:async()=>1,nth:()=>({evaluate:async()=>formFixture})})}
  const buttons=await archiveButtons(page,listURL)
  assert.deepEqual(buttons,[{name:formLabel,index:0,key:form.key}])
  assert.ok(!JSON.stringify(buttons).includes('temporary_value'))
})
test('temporary redirect can only return to the same HTTPS download endpoint',()=>{
  assert.equal(downloadRedirect(formEndpoint,'?token=temporary_value'),formEndpoint+'?token=temporary_value')
  for(const location of ['https://other.example.org/download/file?token=temporary_value',
    '/purchase?token=temporary_value','http://papers.example.org/download/file?token=temporary_value',
    '?token=temporary_value&x=upload','?token=temporary_value&token=duplicate','?auth=temporary_value',
    'https://user@papers.example.org/download/file?token=temporary_value','?token=temporary_value#x',undefined])
    assert.throws(()=>downloadRedirect(formEndpoint,location),/protected/)
})
test('a model-selected archive requires verification and cannot submit from a linked page',async()=>{
  const s=listState(),urls=[listURL],button={index:0,name:formLabel}
  const b={open:async url=>({...page,url,forms:[button]}),
    downloadForm:async(state,url,item)=>{
      assert.equal(url,listURL)
      assert.equal(item,button)
      return {formZip:true,bytes:123,name:'fixture.zip',sha:'hash',url}
    },checkFiles:()=>true}
  const m=listModel('download','open','archive:1','accept')
  for(let i=0;i<3;i++)await listStep(s,urls,m,b)
  assert.equal(s.files?.length||0,0)
  assert.equal(s.queue.current.candidate.label,formLabel)
  await listStep(s,urls,m,b)
  assert.equal(s.files[0].source,listURL)
  const other=listState()
  for(const a of ['download','open','follow:1'])await listStep(other,urls,listModel(a),{...b,open:async url=>({...page,url,forms:url===listURL?[]:[button]})})
  await assert.rejects(listStep(other,urls,{structured:async()=>({action:'archive:1'})},b),/invalid/)
  await assert.rejects(downloadForm('',other,listURL,{},button),/protected/)
  await assert.rejects(downloadForm('',{...other,offline:true},listURL,{},button),/protected/)
})
test('the archive picker can expand links, and failed POSTs are not replayed automatically',async()=>{
  const s=listState(),urls=[listURL]
  const b={open:async url=>({...page,url,forms:[{index:0,name:formLabel}]}),
    downloadForm:async()=>{throw Error('file_page')}}
  const m=listModel('download','open','links','archive:1')
  for(let i=0;i<4;i++)await listStep(s,urls,m,b)
  assert.equal(s.toolError,'file_page')
  await assert.rejects(listStep(s,urls,{structured:async()=>({action:'archive:1'})},b),/invalid/)
  await listStep(s,urls,listModel('follow:1'),b)
  assert.equal(s.page.url,page.links[0].url)
})
test('one-shot ZIP stream enforces type, limits, integrity, duplicate and cleanup checks',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'one-shot-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const files=[]
  const run=response=>streamFormZip(dir,files,listURL,async()=>response)
  const large=responseFor(sampleZip())
  large.headers['content-length']=String(1024**3+1)
  await assert.rejects(run(large),/file_size/)
  await assert.rejects(run(responseFor(Buffer.alloc(100))),/file_type/)
  const short=responseFor(sampleZip())
  short.complete=false
  await assert.rejects(run(short),/file_size/)
  assert.equal(files.length,0)
  const f=await run(responseFor(sampleZip()))
  assert.equal(f.formZip,true)
  assert.ok(intact(dir,files))
  await assert.rejects(run(responseFor(sampleZip())),/duplicate/)
  const {readdirSync}=await import('node:fs')
  assert.deepEqual(readdirSync(dir),[f.name])
})

test('delayed ZIP button offers observation before it can be submitted',async()=>{
  const s=listState(),urls=[listURL],form={index:0,name:formLabel}
  const b={open:async url=>({...page,url,forms:[{...form,disabled:true}]}),
    interact:async p=>({...p,forms:[form]})}
  for(const a of ['download','open'])await listStep(s,urls,listModel(a),b)
  await assert.rejects(listStep(s,urls,{structured:async()=>({action:'archive:1'})},b),/invalid/)
  await listStep(s,urls,listModel('wait'),b)
  const choose={structured:async(_p,_i,f)=>{
    assert.ok(f.action.includes('archive:1'))
    return {action:'defer'}
  }}
  await listStep(s,urls,choose,b)
})
test('single file tasks can select an observed ZIP only on a page explicitly in the original task',async()=>{
  const input=['Save the archive at '+listURL+'.']
  const s={...initial(),plans:[{proof:'files'}],requireFiles:true}
  const b={
    page:{locator:()=>({count:async()=>1,nth:()=>({evaluate:async()=>formFixture})})},
    open:async url=>({...page,url}),
    downloadForm:async(state,url,button,parts)=>{
      assert.equal(url,listURL)
      assert.equal(parts,input)
      assert.equal(button.name,formLabel)
      return {name:'test.zip',bytes:100}
    }
  }
  await apply(s,step('open',listURL),input,b)
  assert.match(view(s),/archive:1/)
  await apply(s,step('download','archive:1'),input,b)
  assert.match(s.feedback,/Saved and hashed/)
  await apply(s,step('download','archive:1'),input,b)
  assert.equal(s.toolError,'protected')
  const other={...initial(),plans:s.plans,requireFiles:true}
  await apply(other,step('open',listURL),['Save the archive at '+listURL+'/other'],b)
  assert.doesNotMatch(view(other),/archive:1/)
  await apply(other,step('download','archive:1'),input,b)
  assert.equal(other.toolError,'protected')
})
test('a bare long public URL is an explicit file target but never a verbatim search query',async()=>{
  const longURL=listURL+'/'+'report-'.repeat(10)
  const s={...initial(),plans:[{proof:'files'}],requireFiles:true}
  await apply(s,step('search',longURL),[longURL],browser)
  assert.equal(s.toolError,'protected')
  assert.equal(s.page,null)
  await apply(s,step('open',longURL),[longURL],browser)
  assert.equal(s.page?.url,longURL)
  const secret=longURL+'?access_token=abc'
  await apply(s,step('open',secret),[secret],browser)
  assert.equal(s.page?.url,longURL)
})

test('one fresh page after a broken ZIP stream still needs a new model selection',async()=>{
  for(const [error,flag,eligible] of [['file_connection',true,true],['file_timeout',true,true],
    ['file_connection',false,false],['file_access',true,false],['file_tls',true,false],['file_page',true,false]]){
    const s=listState(),urls=[listURL]
    let opens=0,submits=0
    const b={
      open:async url=>({...page,url,forms:[{index:0,name:formLabel,key:++opens}]}),
      downloadForm:async(state,url,button)=>{
        assert.equal(button.key,opens)
        submits++
        throw Object.assign(Error(error),{interruptedArchive:flag})
      }
    }
    const run=a=>listStep(s,urls,listModel(a),b)
    for(const a of ['download','open','archive:1'])await run(a)
    assert.equal(submits,1)
    if(!s.queue.current){
      assert.ok(!eligible)
      assert.equal(s.queue.failures[listURL],error)
      continue
    }
    if(eligible){
      await run('reopen')
      assert.equal(opens,2)
      assert.equal(submits,1)
      await run('archive:1')
      assert.equal(submits,2)
    }
    await assert.rejects(listStep(s,urls,{structured:async()=>({action:'reopen'})},b),/invalid/)
  }
})

import {checkSource,destination,generate,matches,publish} from './project.mjs'
import {realpathSync} from 'node:fs'
import {digest} from './engine.mjs'

test('project destination is explicit and exclusive, including dangling links',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'devos-test-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'project.txt'), meta=join(dir,'project.json')
  const target=join(dir,'Змейка.html')
  for(const path of ['test.html',join(dir,'.file.txt'),join(dir,'run.command'),dir+'/../x.txt']) {
    writeFileSync(meta,JSON.stringify({path}))
    assert.throws(()=>destination(file))
  }
  writeFileSync(meta,JSON.stringify({path:target}))
  assert.equal(destination(file),target)
  publish(target,'original')
  assert.throws(()=>publish(target,'another'),{code:'EEXIST'})
  assert.ok(matches(target,digest('original')))
  assert.ok(!matches(target,digest('changed')))
  const link=join(dir,'link.html')
  symlinkSync(join(dir,'missing'),link)
  assert.throws(()=>publish(link,'another'))
  assert.ok(!existsSync(join(dir,'missing')))
})

test('project retries broken syntax without executing scripts or revealing the save path',async()=>{
  const html=script=>`<!doctype html><html><head></head><body><canvas></canvas><script>${script}</script></body></html>`
  const log=[]
  const fake={async generateFile(system,task){
    assert.equal(task,'user prompt')
    assert.ok(!system.includes('private_path'))
    return log.length===1?html('const = ;'):html('throw Error("must not run")')
  }}
  const code=await generate(fake,'user prompt','/private_path/snake.html',action=>log.push(action))
  assert.deepEqual(log,['write','verify','revise','verify'])
  assert.match(code,/Content-Security-Policy/)
  assert.match(code,/must not run/)
  assert.throws(()=>checkSource(html(''),'.html'))
  assert.throws(()=>checkSource(html('x').replace('<script>', '<script src="x">'),'.html'))
  assert.throws(()=>checkSource('{"bad":}', '.json'))
  assert.throws(()=>checkSource('return 3', '.js'))
  assert.equal(checkSource('hello', '.txt'),'hello\n')
  await assert.rejects(generate({async generateFile(){throw Error('too_long')}},'task','/a.js',()=>{}),/invalid/)
})

import {conversationServer} from './talk.mjs'
import {installed} from './local.mjs'

test('local model list skips cloud, embedding-only and unavailable weights',()=>{
  assert.deepEqual(installed([
    {name:'gemma3:4b',size:100},{name:'fake:cloud',size:100},{name:'x',size:20,remote_host:'host'},
    {name:'missing'},{name:'embed',size:1,capabilities:['embedding']}
  ]),['gemma3:4b'])
})

test('Kepos exposes a local SVG mark in both views without exposing the session or arbitrary files',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-brand-'))
  const app=conversationServer(dir)
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r))
  t.after(()=>{app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const {origin,hash}=new URL(app.url())
  for(const view of ['/','/?view=math']){
    const page=await fetch(origin+view)
    assert.match(page.headers.get('content-security-policy'),/img-src 'self';/)
    const html=await page.text()
    assert.match(html,/<title>Kepos/)
    assert.match(html,/rel="icon" href="\/kepos\.svg"/)
    assert.match(html,/class="wordmark">Kepos</)
    assert.doesNotMatch(html,/DEV\/OS|id="orb"/)
  }
  const icon=await fetch(origin+'/kepos.svg')
  assert.equal(icon.status,200)
  assert.match(icon.headers.get('content-type'),/^image\/svg\+xml/)
  const svg=await icon.text()
  assert.match(svg,/<path d="/)
  assert.ok(!svg.includes(hash.slice(1)))
  assert.equal((await fetch(origin+'/unrelated.svg')).status,403)
  const page=await (await fetch(origin+'/')).text()
  const assets=[...page.matchAll(/"(\/assets\/[\w.-]+\.(?:js|css))"/g)].map(match=>match[1])
  assert.ok(assets.some(file=>file.endsWith('.js')))
  assert.ok(assets.some(file=>file.endsWith('.css')))
  for(const file of assets){
    const response=await fetch(origin+file)
    assert.equal(response.status,200)
    const content=await response.text()
    assert.ok(!content.includes(hash.slice(1)))
    if(file.endsWith('.css'))assert.match(content,/mask:url\(["']?\/kepos\.svg/)
  }
})

test('conversation server binds to loopback, requires origin and token, remembers turns across model changes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'devos-chat-'))
  const calls=[]
  const {server,url}=conversationServer(dir,async(model,messages,signal,emit)=>{
    calls.push({model,messages})
    if(model==='broken') throw Error('offline')
    emit('one')
    emit(' two')
  },'',{snapshot:async()=>({rows:[]})})
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  t.after(()=>{server.close();server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const {origin,hash}=new URL(url())
  for(const route of ['/','/?view=math','/?view=guest','/katex.js','/diagram.js']){
    const response=await fetch(origin+route)
    assert.equal(response.status,200)
    assert.ok(!(await response.text()).includes(hash.slice(1)))
  }
  const post=(route,body,token=hash.slice(1),from=origin)=>fetch(origin+route,{
    method:'POST',headers:{Origin:from,'X-Session':token},body:JSON.stringify(body)})
  assert.equal((await post('/read',{},'')).status,403)
  assert.equal((await post('/send',{},hash.slice(1),'http://untrusted.invalid')).status,403)
  assert.equal((await post('/read',{id:'../../file'})).status,400)
  assert.equal((await post('/start',{})).status,400)
  for(const replyLength of ['constructor','__proto__','long',null,4096,['short']])
    assert.equal((await post('/send',{model:'llama',question:'hi',replyLength})).status,400)
  assert.equal(calls.length,0)
  const send=async body=>(await (await post('/send',body)).text()).trim().split('\n').map(line=>JSON.parse(line))
  const first=await send({question:'x = 17',model:'llama'})
  const id=first.at(-1).id
  assert.equal(first[1].text,' two')
  assert.match(calls[0].messages[0].content,/Kepos/)
  assert.doesNotMatch(calls[0].messages[0].content,/DevOS|DEV\/OS/)
  await send({id,question:'2x?',model:'ollama:gemma3:4b',replyLength:'medium'})
  assert.equal(calls[1].messages[1].content,'x = 17')
  assert.equal(calls[1].messages[2].content,'one two')
  assert.ok((await send({id,question:'bad',model:'broken'}))[0].error)
  assert.equal((await post('/graph',{id},'')).status,403)
  const graph=await (await post('/graph',{id})).json()
  const saved=await (await post('/read',{id})).json()
  assert.equal(graph.turns[0].question,saved.turns[0].question)
  assert.equal(graph.turns[0].preview,saved.turns[0].answer.slice(0,320))
  assert.ok(!('answer' in graph.turns[0]))
  assert.equal(saved.turns.length,2)
  assert.equal(saved.turns[1].model,'ollama:gemma3:4b')
  assert.ok(!('replyLength' in saved.turns[1]))
})

import {catalog,folders,library} from './library.mjs'
test('model folders persist and GGUF discovery ignores shards, links, adapters and partial files',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'devos-library-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const first=join(dir,'a-00001-of-00002.gguf')
  for(const f of [first,join(dir,'a-00002-of-00002.gguf'),join(dir,'model-LoRA.gguf'),
    join(dir,'mmproj-x.gguf'),join(dir,'b.gguf.part')]) writeFileSync(f,'GGUF')
  symlinkSync(first,join(dir,'linked.gguf'))
  writeFileSync(join(dir,'bad.gguf'),'text')
  const roots=folders([dir,dir])
  assert.deepEqual(roots,[dir])
  assert.throws(()=>folders(['/']))
  assert.throws(()=>folders(['relative']))
  assert.equal((await catalog(roots)).models.length,1)
  const lib=library(dir)
  const result=await lib.settings(roots)
  assert.equal(result.models[0].path,first)
  assert.deepEqual((await library(dir).settings()).roots,roots)
  await assert.rejects(lib.start('unknown'),/model/)
})

import {history as conversations,prompt as systemPrompt} from './history.mjs'
import {randomUUID} from 'node:crypto'
import {readdirSync} from 'node:fs'
test('only relevant questions opt into formatting hints',()=>{
  for(const q of ['Привет','Какая разница между RS-232 и RS-485?', 'Расскажи про график работы']){
    assert.doesNotMatch(systemPrompt(q),/матем|формул|график|plot|mermaid|sin\(/i)
  }
  assert.match(systemPrompt('Построй график y=x^2'),/plot/)
  assert.match(systemPrompt('Нарисуй диаграмму обмена Modbus'),/mermaid/)
  assert.match(systemPrompt('Реши уравнение'),/LaTeX/)
})

test('legacy conversations branch at a quote, keep annotations private and delete a whole subtree',t=>{
  const dir=mkdtempSync(join(tmpdir(),'devos-tree-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const id=randomUUID(),model='llama'
  writeFileSync(join(dir,id+'.json'),JSON.stringify({id,turns:[
    {model,question:'Modbus?',answer:'RS-485'},{model,question:'unrelated',answer:'later'}]}))
  const store=conversations(dir)
  const root={id,at:'t0',side:'answer',start:0,quote:'RS-485'}
  const note=store.edit('/note',{...root,text:'private'}).notes[0]
  store.edit('/note',{...root,parent:note.id,text:'child'})
  const fork=store.edit('/branch',{...root,title:'interface'})
  const branch=fork.branch
  assert.equal(fork.turns.length,1)
  assert.equal(fork.notes.length,2)
  const send=store.begin({id,branch,model,question:'Чем отличается RS-232?'})
  assert.match(send.messages.at(-1).content,/RS-485/)
  assert.doesNotMatch(JSON.stringify(send.messages),/unrelated|later|private|child/)
  store.edit('/rename',{id,title:'new'})
  store.edit('/rename',{id,branch,title:'renamed'})
  const {turn}=send.finish('branch answer')
  assert.equal(store.list()[0].label,'new')
  assert.equal(store.list()[0].branches[0].title,'renamed')
  assert.equal(store.edit('/read',{id}).turns.length,2)
  assert.throws(()=>store.edit('/branch',{...root,at:turn}))
  const child=store.edit('/branch',{...root,at:turn,branch,quote:'answer'})
  const graph=store.graph(id)
  assert.equal(graph.title,'new')
  assert.equal(graph.turns.length,3)
  assert.equal(graph.turns[0].notes,2)
  assert.equal(graph.branches[0].title,'renamed')
  assert.equal(graph.branches[1].at,turn)
  assert.doesNotMatch(JSON.stringify(graph),/private|child/)
  const inFlight=store.begin({id,branch:child.branch,model,question:'more?'})
  store.edit('/note',{...root,branch,at:turn,text:'fork note'})
  store.edit('/delete',{id,branch,confirm:true})
  assert.throws(()=>inFlight.finish('stale'))
  assert.equal(store.graph(id).branches.length,0)
  assert.equal(store.graph(id).turns.length,2)
  assert.equal(store.list()[0].branches.length,0)
  assert.doesNotMatch(JSON.stringify(store.edit('/read',{id})),/branch answer|fork note/)
  assert.equal(store.edit('/delete',{id,note:note.id,confirm:true}).notes.length,0)
  const pending=store.begin({id,model,question:'another'})
  assert.throws(()=>store.edit('/delete',{id}))
  assert.equal(store.edit('/delete',{id,confirm:true}).deleted,true)
  assert.throws(()=>pending.finish('must not return'))
  assert.deepEqual(conversations(dir).list(),[])
})

test('branch confirmation rejects newly added messages, forks and a missing branch id',t=>{
  const dir=mkdtempSync(join(tmpdir(),'devos-prune-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const store=conversations(dir),model='llama'
  const {id,turn}=store.begin({question:'root',model}).finish('source')
  const anchor={id,at:turn,side:'answer',start:0,quote:'source'}
  const {branch}=store.edit('/branch',{...anchor,title:'test'})
  const cut={branches:[branch],questions:0}
  assert.throws(()=>store.edit('/delete',{id,confirm:true,cut}))
  assert.throws(()=>store.edit('/delete',{id,branch:'root',confirm:true,cut}))
  store.begin({id,branch,model,question:'new'}).finish('on the branch')
  assert.throws(()=>store.edit('/delete',{id,branch,confirm:true,cut}),/stale/)
  const nested=store.edit('/branch',{...anchor,branch,title:'from an inherited answer'})
  cut.questions=1
  assert.throws(()=>store.edit('/delete',{id,branch,confirm:true,cut}),/stale/)
  assert.equal(store.graph(id).branches.length,2)
  cut.branches.push(nested.branch)
  const remaining=store.edit('/delete',{id,branch,confirm:true,cut})
  assert.equal(remaining.branch,'root')
  assert.equal(remaining.branches.length,0)
  assert.equal(remaining.turns[0].answer,'source')
  assert.throws(()=>store.edit('/delete',{id,branch,confirm:true,cut}))
  assert.equal(store.list().length,1)
})

test('diagram documents are sandboxed, edits require the session and theme survives restarts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'devos-theme-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const themes=['oled','green','graphite','light','matrix']
  for(const [i,theme] of themes.entries()){
    const app=conversationServer(dir)
    await new Promise(r=>app.server.listen(0,'127.0.0.1',r))
    try{
      const {origin,hash}=new URL(app.url())
      const response=await fetch(origin+'/diagram')
      const policy=response.headers.get('content-security-policy')
      assert.match(policy,/sandbox allow-scripts/)
      assert.doesNotMatch(policy,/allow-same-origin/)
      assert.equal((await fetch(origin+'/mermaid/talk.js')).status,403)
      const post=(route,body,token=hash.slice(1))=>fetch(origin+route,{method:'POST',
        headers:{Origin:origin,'X-Session':token},body:JSON.stringify(body)})
      for(const route of ['/delete','/branch','/note','/rename','/theme'])
        assert.equal((await post(route,{},'bad')).status,403)
      assert.equal((await post('/theme',{theme:'untrusted'})).status,400)
      assert.deepEqual(await (await post('/theme',{})).json(),{theme})
      for(const view of ['/','/?view=math']){
        const page=await (await fetch(origin+view)).text()
        assert.ok(page.includes('data-theme="'+theme+'"'))
      }
      const next=themes[(i+1)%themes.length]
      assert.deepEqual(await (await post('/theme',{theme:next})).json(),{theme:next})
    }finally{
      await new Promise(resolve=>{
        app.server.close(resolve)
        app.server.closeAllConnections()
      })
    }
  }
})

import {memoryService,parseProcesses,describeMemory,needsConfirmation} from './memory.mjs'

function memoryFixture(){
  const home='/Users/example',listeners='p4321\nf3\nn127.0.0.1:8080\n'
  const table=' 4321  501 7168 Sat Dec 26 12:31:28 2026    '+home+'/Documents/Models/Qwen/llama-cpp/bin/llama-server'
  const fake={home,listeners,table,procs:parseProcesses(table,listeners,501,home),killed:[],requests:[],
    slots:[{is_processing:false}],models:[{name:'gemma:4b',size:10,digest:'one'}]}
  fake.service=memoryService({
    inspect:async()=>fake.procs,terminate:pid=>{fake.killed.push(pid);fake.procs=[]},wait:async()=>{},
    request:async(path,body)=>{
      if(path==='/v1/models')return {data:fake.procs.length?[{id:'qwen-00001-of-00002.gguf',meta:{size:600}}]:[]}
      if(path==='/slots')return fake.slots
      if(path==='/api/ps')return {models:fake.models}
      if(path==='/api/generate'){
        fake.requests.push(body)
        fake.models=[]
        return {done:true}
      }
      throw Error('route')
    }
  })
  return fake
}

test('memory snapshot distinguishes weights from resident memory and checks listener ownership',async()=>{
  const {service,procs,table,listeners,home}=memoryFixture()
  const state=await service.snapshot()
  assert.deepEqual(state.rows.map(r=>[r.name,r.bytes,r.weights]),[['qwen',7168*1024,600],['gemma:4b',10,undefined]])
  assert.equal(procs[0].trusted,true)
  assert.equal(procs[0].listener,true)
  assert.deepEqual(parseProcesses(table,listeners,777,home),[])
  assert.equal(parseProcesses(table,listeners.replace('127.0.0.1','*'),501,home)[0].listener,false)
  assert.equal(parseProcesses(table.replace(home,'/tmp'),listeners,501,home)[0].trusted,false)
  assert.equal(needsConfirmation(state,'ollama:gemma:4b'),false)
  assert.equal(needsConfirmation(state,'ollama:other'),true)
  assert.match(describeMemory(state),/make unload MODEL=llama/)
  assert.match(describeMemory(state),/make unload MODEL=ollama:gemma:4b/)
})

test('unload refuses changed, unverified and busy processes, including a race after the snapshot',async()=>{
  const f=memoryFixture(),{service}=f
  const [row]=(await service.snapshot()).rows
  await assert.rejects(service.release({id:'llama',key:'stale'}))
  f.slots=[{is_processing:true}]
  await assert.rejects(service.release(row),/занята/)
  f.slots=[]
  await assert.rejects(service.release(row),/подтвердить/)
  f.slots=[{is_processing:false}]
  f.procs[0].trusted=false
  await assert.rejects(service.release(row))
  f.procs[0].trusted=true
  let checks=0
  Object.defineProperty(f,'procs',{get(){
    return parseProcesses(f.table.replace('12:31:28',++checks>=3?'12:31:29':'12:31:28'),f.listeners,501,f.home)
  }})
  await assert.rejects(service.release(row),/изменился/)
  assert.deepEqual(f.killed,[])
})

test('unload accepts only currently loaded local targets, waits for removal and ignores client PID',async()=>{
  const f=memoryFixture()
  const [llama,ollama]=(await f.service.snapshot()).rows
  await f.service.release({...llama,pid:99999})
  assert.deepEqual(f.killed,[4321])
  await assert.rejects(f.service.release(llama))
  f.models[0].remote_host='remote'
  await assert.rejects(f.service.release(ollama))
  delete f.models[0].remote_host
  await f.service.release(ollama)
  await assert.rejects(f.service.release(ollama))
  assert.deepEqual(f.requests,[{model:'gemma:4b',keep_alive:0,stream:false}])
  assert.deepEqual((await f.service.snapshot()).rows,[])
})

test('memory endpoint requires confirmation and blocks accidental second loads before generation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'devos-ram-'))
  const fake=memoryFixture()
  const app=conversationServer(dir,undefined,'',fake.service)
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r))
  t.after(()=>{app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const {origin,hash}=new URL(app.url())
  const post=(route,body,token=hash.slice(1))=>fetch(origin+route,{method:'POST',
    headers:{Origin:origin,'X-Session':token},body:JSON.stringify(body)})
  const [llama]=(await (await post('/memory',{})).json()).rows
  assert.equal((await post('/release',{...llama,confirm:true},'')).status,403)
  assert.equal((await post('/release',llama)).status,400)
  assert.equal((await post('/send',{question:'hello',model:'ollama:unloaded'})).status,412)
  assert.deepEqual(fake.killed,[])
  assert.equal((await post('/release',{...llama,confirm:true})).status,200)
  assert.deepEqual(fake.killed,[4321])
  assert.equal((await post('/load',{id:'unknown'})).status,412)
  assert.equal((await post('/start',{})).status,412)
})

import {inviteGuest,localNetwork,onNetwork} from './guest.mjs'
const testNet={address:'127.0.0.1',netmask:'255.0.0.0'}
const guestFixture={
  network:testNet,qr:async()=>'',model:'ollama:local',models:async()=>[{id:'ollama:local'}],
  memory:{snapshot:async()=>({rows:[],ollama:'online',llama:'offline',processes:true})},
  ownerBusy:()=>false
}
function guestRequest(origin,path,key,data={},source=origin){
  return fetch(origin+path,{method:'POST',headers:{Origin:source,'X-Guest':key,'Content-Type':'application/json'},
    body:JSON.stringify(data)})
}

test('guest listener only selects private physical interfaces and checks the subnet',()=>{
  const local={address:'192.168.101.22',netmask:'255.255.254.0'}
  const skip={utun1:[local],en0:[{...local,address:'203.0.113.9'}],lo0:[testNet]}
  assert.equal(localNetwork(skip),undefined)
  assert.deepEqual(localNetwork({...skip,en2:[local]}),local)
  assert.equal(onNetwork('192.168.100.2',local),true)
  assert.equal(onNetwork('192.168.102.2',local),false)
  assert.equal(onNetwork('::1',local),false)
})

test('guest invitation is opt-in, one-use, model-bound, and isolated from owner data and commands',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'guest-chat-'))
  const calls=[]
  const saved=conversations(dir).begin({question:'owner private question',model:'llama'}).finish('owner private answer')
  const ownerStore=conversations(dir),original=ownerStore.edit('/read',saved)
  const generate=async(model,messages,signal,emit,limit)=>{calls.push({model,messages,limit});emit('**Ответ**')}
  const app=conversationServer(dir,generate,'',guestFixture.memory,args=>inviteGuest({...guestFixture,...args}))
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r))
  t.after(()=>{app.stop();app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const {origin:owner,hash}=new URL(app.url())
  const control=async(action,key=hash.slice(1))=>fetch(owner+'/guest',{method:'POST',headers:{
    Origin:owner,'X-Session':key},body:JSON.stringify({action,model:'ollama:local'})})
  assert.deepEqual(await (await control('status')).json(),{})
  assert.equal((await control('open','wrong')).status,403)
  const invitation=await (await control('open')).json()
  const {origin,hash:link}=new URL(invitation.url)
  assert.notEqual(origin,owner)
  assert.notEqual(hash,link)
  assert.equal(calls.length,0)
  const page=await (await fetch(origin+'/')).text()
  assert.match(page,/Гостевой чат/)
  for(const secret of [link.slice(1),hash.slice(1),'owner private',saved.id,'talk.js'])
    assert.ok(!page.includes(secret))
  const ownerHTML=await (await fetch(owner+'/')).text()
  const assets=html=>[...html.matchAll(/"(\/assets\/[\w.-]+\.(?:js|css))"/g)].map(match=>match[1])
  assert.ok(assets(page).some(file=>file.endsWith('.js')))
  for(const file of assets(page)){
    const asset=await fetch(origin+file)
    assert.equal(asset.status,200)
    if(file.endsWith('.js'))assert.doesNotMatch(await asset.text(),/X-Session|\/sessions|\/settings|\/release|\/branch/)
  }
  for(const file of [...assets(ownerHTML),'/diagram','/diagram.js','/katex.js','/assets/nope.js'])
    assert.equal((await fetch(origin+file)).status,403)
  const joinGuest=(key,source)=>guestRequest(origin,'/join',key,{},source)
  assert.equal((await joinGuest(hash.slice(1))).status,403)
  assert.equal((await joinGuest(link.slice(1),owner)).status,403)
  const joined=await Promise.all([joinGuest(link.slice(1)),joinGuest(link.slice(1))])
  assert.deepEqual(joined.map(r=>r.status).sort(),[200,403])
  const {session}=await joined.find(r=>r.ok).json()
  assert.ok(session&&session!==link.slice(1))
  const post=(path,data)=>guestRequest(origin,path,session,data)
  assert.equal((await control('status',session)).status,403)
  const status=await (await control('status')).json()
  assert.equal(status.used,true)
  assert.equal(status.url,undefined)
  assert.equal((await guestRequest(origin,'/state',link.slice(1))).status,403)
  for(const route of ['/guest','/list','/catalog','/sessions','/graph','/read','/delete','/theme','/load','/start','/release','/memory','/settings','/note','/branch','/rename','/talk.js','/api/chat']){
    assert.equal((await post(route,{id:saved.id})).status,403,route)
    assert.equal((await fetch(origin+route)).status,403,route)
  }
  for(const field of ['model','messages','id','branch','roots','tools','maxTokens','replyLength'])
    assert.equal((await post('/send',{question:'hi',[field]:'other'})).status,400)
  assert.equal((await post('/send',{question:'x'.repeat(4001)})).status,400)
  assert.equal(calls.length,0)
  for(const [question,replyLength] of [['Привет','short'],['Продолжим','detailed']]){
    const response=await post('/send',{question,replyLength})
    assert.equal(response.status,200)
    assert.match(await response.text(),/Ответ/)
  }
  assert.deepEqual(calls.map(c=>c.limit),[256,2048])
  assert.match(calls[1].messages[0].content,/подробно/)
  assert.equal(calls[1].model,'ollama:local')
  assert.deepEqual(calls[1].messages.slice(1).map(m=>m.content),['Привет','**Ответ**','Продолжим'])
  assert.ok(!JSON.stringify(calls).includes('owner private'))
  assert.equal((await (await post('/state')).json()).turns.length,2)
  await post('/clear')
  assert.deepEqual((await (await post('/state')).json()).turns,[])
  assert.deepEqual(ownerStore.edit('/read',saved),original)
  assert.deepEqual(ownerStore.list().map(c=>c.id),[saved.id])
  await control('close')
  await assert.rejects(post('/state'))
})

test('guest cannot load a second model, run concurrently, or keep generating after revocation',async t=>{
  let blocked=false,owner=false,stopped=false
  const guest=await inviteGuest({...guestFixture,ownerBusy:()=>owner,
    memory:{snapshot:async()=>({rows:blocked?[{id:'llama'}]:[],ollama:'online',llama:'offline',processes:true})},
    generate:async(model,messages,signal,emit)=>{
      emit('first')
      await new Promise(r=>signal.addEventListener('abort',()=>{stopped=true;r()},{once:true}))
    }})
  t.after(guest.close)
  const {origin,hash}=new URL(guest.status().url)
  const {session}=await (await guestRequest(origin,'/join',hash.slice(1))).json()
  const send=()=>guestRequest(origin,'/send',session,{question:'test'})
  blocked=true
  assert.equal((await send()).status,503)
  blocked=false
  owner=true
  assert.equal((await send()).status,409)
  owner=false
  const first=await send()
  assert.equal(first.status,200)
  assert.equal(guest.busy,true)
  assert.equal((await send()).status,409)
  guest.close()
  assert.ok(stopped)
  await assert.rejects(first.text())
  assert.equal(guest.active,false)
})

test('guest access expires without an open owner tab and rejects uninstalled models',async t=>{
  await assert.rejects(inviteGuest({...guestFixture,model:'ollama:missing'}),/модель/)
  const guest=await inviteGuest({...guestFixture,lifetime:20})
  t.after(guest.close)
  const {origin}=new URL(guest.status().url)
  await new Promise(r=>setTimeout(r,50))
  assert.deepEqual(guest.status(),{})
  await assert.rejects(fetch(origin))
})

import {shortTitle,cleanTitle} from './titles.mjs'

test('compact titles capture the topic of a follow-up, preserve technical names and reject prose',()=>{
  assert.equal(shortTitle('а как работает протокол Modbus?'),'Протокол Modbus')
  assert.equal(shortTitle('какие ещё есть аналоги?','протокол Modbus'),'Аналоги Modbus')
  assert.equal(shortTitle('А какие ещё есть аналоги этого протокола?', 'протокол','Как работает Modbus?'),'Аналоги Modbus')
  assert.equal(shortTitle('Чем отличается RS-232 от RS-485?'),'RS-232 и RS-485')
  assert.equal(shortTitle('Чем отличается от RS-232?','RS-485'),'RS-232 и RS-485')
  assert.equal(shortTitle('Что такое TCP/IP?'),'Основы TCP/IP')
  assert.equal(shortTitle('Compare TCP','','How does UDP work?'),'TCP vs UDP')
  assert.equal(shortTitle('Difference between HTTP and MQTT?'),'HTTP vs MQTT')
  assert.equal(cleanTitle(' «аналоги Modbus» '),'Аналоги Modbus')
  assert.equal(cleanTitle('RS-232 и RS-485'),'RS-232 и RS-485')
  for(const bad of ['','Modbus','Вот короткое название беседы','**Новая тема**','Две строки\nОбъяснение','<b>Плохое имя</b>'])
    assert.equal(cleanTitle(bad),'')
})

test('legacy labels are shortened only for display and explicit renames win',t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-legacy-titles-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const id=randomUUID(),branch=randomUUID()
  const title='какие ещё есть аналоги?',file=join(dir,id+'.json')
  const raw=JSON.stringify({id,turns:[{question:'А как работает протокол Modbus?',answer:'Modbus'}],
    branches:[{id:branch,parent:'root',at:'t0',quote:'Modbus',side:'answer',start:0,title}]})
  writeFileSync(file,raw)
  const h=conversations(dir)
  assert.equal(h.list()[0].label,'Протокол Modbus')
  assert.equal(h.list()[0].branches[0].title,'Аналоги Modbus')
  assert.equal(h.edit('/read',{id,branch}).branches[0].originalTitle,title)
  assert.equal(readFileSync(file,'utf8'),raw)
  h.edit('/rename',{id,branch,title})
  assert.equal(h.list()[0].branches[0].title,title)
})

test('a branch uses the full prompt once, keeps its quote and respects a rename during titling',t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-first-question-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const h=conversations(dir),model='llama'
  const {id,turn}=h.begin({model,question:'Как работает протокол Modbus?'}).finish('Существуют Modbus и другие протоколы.')
  const anchor={id,at:turn,side:'answer',start:11,quote:'Modbus'}
  h.begin({id,model,question:'later'}).finish('unrelated')
  h.edit('/note',{...anchor,text:'private'})
  const question='Какие ещё есть аналоги?\n'+'Сравни варианты на примере промышленной сети. '.repeat(5).trim()
  const fork=h.edit('/branch',{...anchor,question})
  const branch=fork.branch
  assert.equal(fork.turns.length,1)
  assert.equal(fork.branches[0].title,'Аналоги Modbus')
  const first=h.begin({id,branch,question,model})
  assert.equal(first.messages.at(-1).content,'Цитата из беседы для уточнения: «Modbus»\n\n'+question)
  assert.doesNotMatch(JSON.stringify(first.messages),/private|later|unrelated/)
  const saved=first.finish('CANopen')
  assert.equal(h.edit('/read',{id,branch}).turns.at(-1).question,question)
  const job=h.titleRequest({...saved,branch})
  assert.equal(job.question,question)
  assert.equal(job.quote,'Modbus')
  assert.equal(job.answer,'CANopen')
  h.edit('/rename',{id,branch,title:'Свой вариант'})
  assert.equal(job.apply('Другие протоколы'),undefined)
  assert.equal(h.list()[0].branches[0].title,'Свой вариант')
  assert.equal(h.titleRequest({...saved,branch}),undefined)
  const then=h.begin({id,branch,question:'Следующий вопрос',model})
  assert.equal(then.messages.at(-1).content,'Следующий вопрос')
  assert.equal(then.messages.filter(m=>m.content.includes('Цитата из беседы')).length,1)
  assert.throws(()=>h.edit('/branch',{...anchor,question:'x'.repeat(8001)}))
})

test('only a just-answered first turn can refine its title using the same resident model',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-titles-'))
  const calls=[],model='ollama:local'
  let loaded=true
  const app=conversationServer(dir,async(id,messages,signal,emit,limit)=>{
    calls.push({id,messages,limit})
    emit(limit?'Сравнение протоколов':'Ответ')
  },'',{snapshot:async()=>({rows:loaded?[{id:model}]:[]})})
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r))
  t.after(()=>{app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const {origin,hash}=new URL(app.url())
  const post=(path,data)=>fetch(origin+path,{method:'POST',headers:{Origin:origin,'X-Session':hash.slice(1)},body:JSON.stringify(data)})
  const ask=async data=>JSON.parse((await (await post('/send',{model,question:'Что такое Modbus?',...data})).text()).trim().split('\n').at(-1))
  const name=async saved=>(await post('/title',{...saved,model:'ollama:other'})).json()
  const root=await ask({})
  assert.deepEqual(await name(root),{title:'Сравнение протоколов'})
  assert.equal(calls[1].id,model)
  assert.equal(calls[1].limit,32)
  assert.equal(conversations(dir).list()[0].label,'Сравнение протоколов')
  assert.deepEqual(await name(root),{})
  assert.deepEqual(await name(await ask({id:root.id})),{})
  const next=await ask({})
  loaded=false
  assert.deepEqual(await name(next),{})
  assert.equal(calls.length,4)
})

test('a follow-up cancels a pending title without changing the conversation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kepos-title-stop-'))
  const model='llama'
  let started,aborted=false
  const ready=new Promise(r=>{started=r})
  const app=conversationServer(dir,async(id,messages,signal,emit,limit)=>{
    if(!limit){emit('Answer');return}
    started()
    await new Promise(r=>signal.addEventListener('abort',()=>{aborted=true;r()},{once:true}))
    emit('Late label')
  },'',{snapshot:async()=>({rows:[{id:model}]})})
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r))
  t.after(()=>{app.stop();app.server.close();app.server.closeAllConnections();rmSync(dir,{recursive:true,force:true})})
  const {origin,hash}=new URL(app.url())
  const post=(path,data)=>fetch(origin+path,{method:'POST',headers:{Origin:origin,'X-Session':hash.slice(1)},body:JSON.stringify(data)})
  const ask=async data=>JSON.parse((await (await post('/send',{model,...data})).text()).trim().split('\n').at(-1))
  const root=await ask({question:'Как работает протокол Modbus?'})
  const pending=post('/title',root)
  await ready
  await ask({id:root.id,question:'Ещё вопрос'})
  assert.deepEqual(await (await pending).json(),{})
  assert.ok(aborted)
  assert.equal(conversations(dir).list()[0].label,'Протокол Modbus')
  assert.equal(conversations(dir).edit('/read',root).turns.length,2)
})
