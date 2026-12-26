import {lstatSync,realpathSync,readFileSync,writeFileSync,linkSync,unlinkSync} from 'node:fs'
import {basename,dirname,extname,join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Script} from 'node:vm'
import {digest} from './engine.mjs'

// Only the native Save panel chooses the path. A prompt never grants write access.
export function destination(file) {
  const meta=join(dirname(file),'project.json')
  const info=lstatSync(meta)
  if(!info.isFile()||info.size>8192) throw Error('destination')
  const {path}=JSON.parse(readFileSync(meta,'utf8'))
  if(typeof path!=='string'||path!==resolve(path)||realpathSync(dirname(path))!==dirname(path)||
     basename(path).startsWith('.')||/[\x00-\x1f]/.test(path)||
     !['.html','.js','.json','.md','.txt'].includes(extname(path).toLowerCase())) throw Error('destination')
  return path
}

const instruction=`Create the complete requested file. Return only its final contents, no markdown fences, explanation or plan. The user already chose its location. Use the user's language. Make the result useful and complete within a single short file. Do not use network access, external resources or shell commands.`
const web=`Produce one self-contained HTML5 document starting with <!doctype html><html><head> and ending with </html>. Use inline CSS and classic inline JavaScript. No imports, eval, remote links, navigation, forms, storage requirements or external assets. Make an original, polished responsive layout with a clear visual hierarchy. For a game, implement the actual playable mechanics in canvas with visible start/restart controls, score, keyboard and touch input. Draw the initial state immediately. Use a single animation loop. Check input, collisions, scoring and reset. Trace a key press through the next tick. Never overwrite a queued direction with the previous direction. Ensure each update applies the queued turn before moving. Handle a full board without looping. Keep it compact, under 2300 tokens.`
const policy=`<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`

export function checkSource(raw,ext) {
  let code=raw.trim().replace(/^```[\w-]*\s*\n([\s\S]*?)\n```$/,'$1').trim()
  if(!code||code.includes('\0')||Buffer.byteLength(code)>128*1024) throw Error('invalid')
  if(ext==='.json') JSON.parse(code)
  if(ext==='.js') new Script(code)
  if(ext==='.html') {
    if(!/^<!doctype html>\s*<html\b[^>]*>\s*<head\s*>/i.test(code)||
       !/<body\b[^>]*>\s*\S[\s\S]*<\/body>\s*<\/html>$/i.test(code)||
       /<(?:iframe|object|embed|base|form)\b|<meta[^>]*http-equiv\s*=\s*["']?refresh|<script[^>]*\bsrc\s*=/i.test(code))
      throw Error('invalid')
    const scripts=[...code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    if(scripts.length!==(code.match(/<script\b/gi)||[]).length||
       (/<canvas\b/i.test(code)&&!scripts.some(m=>m[1].trim()))) throw Error('invalid')
    // Compile only. Never evaluate generated JavaScript inside the runner.
    for(const [,source] of scripts) new Script(source)
    code=code.replace(/<head\s*>/i,'$&'+policy)
  }
  return code+'\n'
}

export async function generate(model,task,path,progress) {
  const ext=extname(path).toLowerCase()
  let feedback=''
  for(let attempt=0;attempt<3;attempt++) {
    progress(attempt?'revise':'write')
    try {
      const source=await model.generateFile([instruction,ext==='.html'?web:'Format: '+ext,feedback].join('\n'),task)
      progress('verify')
      return checkSource(source,ext)
    } catch(error) {
      if(error.message==='too_long') feedback='Last response exceeded the limit. Use a much shorter complete implementation.'
      else if(error instanceof SyntaxError||error.message==='invalid')
        feedback='Rewrite the complete file. Check document structure, delimiters and syntax. '+(error instanceof SyntaxError?error.message.slice(0,140):'')
      else throw error
    }
  }
  throw Error('invalid')
}

export function matches(path,hash) {
  const stat=lstatSync(path,{throwIfNoEntry:false})
  return Boolean(stat?.isFile()&&stat.size<=128*1024&&digest(readFileSync(path))===hash)
}

// Publish by exclusive hard link so a concurrent save cannot be overwritten.
export function publish(path,code) {
  const temp=join(dirname(path),'.devos-'+randomUUID())
  writeFileSync(temp,code,{flag:'wx',mode:0o600})
  try { linkSync(temp,path) } finally { unlinkSync(temp) }
}
