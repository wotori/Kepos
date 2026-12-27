import {lstatSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

export function themePreference(dir){
  const themeFile=join(dir,'theme')
  return function theme(value){
    const choices=['oled','green','graphite','light','matrix']
    if(value!==undefined){
      if(!choices.includes(value))throw Error('theme')
      if(lstatSync(themeFile,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('theme')
      writeFileSync(themeFile,value,{mode:0o600})
    }
    try{
      const stat=lstatSync(themeFile,{throwIfNoEntry:false})
      const saved=stat?.isFile()&&stat.size<32?readFileSync(themeFile,'utf8'):''
      if(choices.includes(saved))return saved
    }catch{}
    return 'oled'
  }
}
