// Freeze an allowlist at process startup. A request can never name a path on
// disk, and an existing tab keeps its matching chunks across local rebuilds.
import {readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const types={js:'text/javascript',css:'text/css',svg:'image/svg+xml'}
const runner=fileURLToPath(new URL('../',import.meta.url))
const icon=readFileSync(join(runner,'web/public/kepos.svg'))
// Optional local installation. No CDN requests or automatic downloads.
function mathRenderer() {
  const candidates=['/Applications/ChatGPT Classic.app/Contents/Frameworks/ChatGPT.framework/Versions/A/Resources/OAIMarkdown_OAIMarkdown.bundle/katex/katex.min.js',
    '/opt/homebrew/lib/node_modules/katex/dist/katex.min.js','/usr/local/lib/node_modules/katex/dist/katex.min.js']
  for(const path of candidates) {
    try {return readFileSync(path)} catch {}
  }
  return ''
}

export function webAssets(app,theme){
  const owner=app==='owner'
  const dir=join(runner,'web','dist',owner?'owner':'guest')
  const page=readFileSync(join(dir,owner?'index.html':'guest.html'),'utf8')
  const files=new Map([['/kepos.svg',icon]])
  for(const file of readdirSync(join(dir,'assets'),{withFileTypes:true})){
    if(file.isFile()&&/^[\w.-]+\.(js|css)$/.test(file.name))
      files.set('/assets/'+file.name,readFileSync(join(dir,'assets',file.name)))
  }
  if(owner){
    files.set('/katex.js',mathRenderer())
    files.set('/diagram.js',readFileSync(join(runner,'web/dist/frame/diagram.js')))
  }
  return (url,res,remote=false,restricted=false)=>{
    if(url==='/'||owner&&(url==='/?view=math'||url==='/?view=guest'||url.startsWith('/?chat='))){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
      const provider=restricted?'data-private-gpu="true" ':remote==='cloudflare'?'data-cloudflare="true" ':''
      const shell=remote?page.replace('<html ','<html data-remote="true" '+provider):page
      res.end(owner?shell.replace('data-theme="oled"','data-theme="'+theme()+'"'):page)
    }else if(files.has(url)){
      res.writeHead(200,{'Content-Type':types[url.split('.').pop()]+'; charset=utf-8'})
      res.end(files.get(url))
    }else return false
    return true
  }
}
