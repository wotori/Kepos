// Only the separate Arcade worker uses the configured local launcher.
import {spawn} from 'node:child_process'
import {lstatSync,readFileSync} from 'node:fs'
import {isAbsolute} from 'node:path'

export function startTaskModel(launcher) {
  if (!launcher || !isAbsolute(launcher)) return
  let zsh
  try {
    const stat=lstatSync(launcher)
    if (!stat.isFile() || stat.size>65536) return
    zsh=/^#!\s*\/bin\/zsh\b/.test(readFileSync(launcher,'utf8'))
  } catch { return }
  const options={detached:true,stdio:'ignore'}
  const child=zsh ? spawn('/bin/zsh',['-f',launcher],options) : spawn(launcher,[],options)
  child.once('error',()=>{})
  child.unref()
}
