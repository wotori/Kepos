// Use an existing local renderer only. No installs, CDN or diagram upload.
import {lstatSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'

function findRenderer(){
  for(const root of ['/opt/homebrew/lib/node_modules','/usr/local/lib/node_modules']){
    const dir=join(root,'mermaid/dist')
    if(lstatSync(join(dir,'mermaid.min.js'),{throwIfNoEntry:false})?.isFile())
      return {dir,entry:'mermaid.min.js',single:true}
  }
  const dir='/Applications/Visual Studio Code.app/Contents/Resources/app/extensions/mermaid-markdown-features/webview-out'
  try{
    for(const name of readdirSync(dir)){
      if(!/^chunk-[\w-]+\.js$/.test(name))continue
      const path=join(dir,name),stat=lstatSync(path)
      if(stat.isFile()&&stat.size<3000000&&readFileSync(path,'utf8').includes('mermaid/dist/mermaid.core.mjs:'))
        return {dir,entry:name}
    }
  }catch{}
}

export function diagramAssets(){
  const renderer=findRenderer()
  return (url,origin,res)=>{
    const script=renderer?.single?'<script src="/mermaid/mermaid.min.js"></script>':''
    if(url==='/diagram'){
      res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox allow-scripts; script-src "+origin+"/mermaid/ "+origin+"/diagram.js; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors "+origin)
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
      res.end('<!doctype html><meta charset=utf-8><style>body{margin:0;text-align:center;pointer-events:none}svg{height:auto}</style>'+
        script+'<body data-entry="'+(renderer?.entry||'')+'"><script src="/diagram.js"></script>')
      return true
    }
    if(!renderer||!/^\/mermaid\/[\w.-]+\.js$/.test(url))return false
    const name=url.slice(9)
    if(renderer.single&&name!==renderer.entry)return false
    try{
      const path=join(renderer.dir,name)
      if(!lstatSync(path).isFile())return false
      const js=readFileSync(path)
      // The sandboxed frame has an opaque origin.
      res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Access-Control-Allow-Origin':'*'})
      res.end(js)
      return true
    }catch{return false}
  }
}
