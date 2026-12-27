// Interactive setup only. Credentials and browser login stay with cloudflared.
// Never replace an existing config or use --overwrite-dns.
import {spawnSync} from 'node:child_process'
import {existsSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createInterface} from 'node:readline/promises'
import {pathToFileURL} from 'node:url'
import {cloudflared,publicConfig,home,configPath,prepareCloudflare} from './cloudflare.mjs'

export async function setup({ask,run,save,hasCert,log=console.log}){
  log('В Cloudflare Zero Trust → Access создайте Self-hosted приложение на весь отдельный поддомен.')
  log('Разрешите вход только своему email, включите MFA. Скопируйте Application Audience (AUD).')
  log('Не вводите пароли или токены. Подробности в tools/qwen-runner/CLOUDFLARE.md.')
  const read=async prompt=>(await ask(prompt)).trim()
  const host=await read('Новый адрес без https:// (например, kepos.example.com) > ')
  const team=await read('Имя команды перед .cloudflareaccess.com > ')
  const email=await read('Email владельца > ')
  const aud=await read('Application Audience (AUD) > ')
  const existing=await read('UUID отдельного локального туннеля или Enter для создания > ')
  const draft={host,team,email,aud,tunnel:existing||'00000000-0000-0000-0000-000000000000'}
  const config=publicConfig(draft)
  const route=existing?await read('DNS уже направлен на этот туннель? (y/N) > ')!=='y':true
  if(route){
    if(!hasCert)log('Cloudflare откроет вход и сохранит учётный сертификат управления туннелями в ~/.cloudflared/cert.pem.')
    log((existing?'Используем существующий туннель.':'Создадим отдельный туннель kepos.')+
      ' Добавим DNS-запись для '+config.host+' без замены существующих записей.')
    if(await read('Подтвердите, что Access настроен и изменения разрешены. Введите yes > ')!=='yes')
      throw Error('Настройка отменена.')
    if(!hasCert)run(['login'])
    if(!existing){
      run(['create','kepos'])
      draft.tunnel=await read('Вставьте UUID из строки Created tunnel (без пути к файлу) > ')
      publicConfig(draft)
    }
  }
  save(draft)
  if(route)run(['route','dns',draft.tunnel,config.host])
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const rl=createInterface({input:process.stdin,output:process.stdout})
  try{
    if(!process.stdin.isTTY)throw Error('Запустите make kepos-public-setup в Терминале Mac.')
    if(existsSync(configPath))throw Error('Настройки уже есть в '+configPath+'. Выполните make kepos-public-check.')
    const binary=cloudflared()
    process.umask(0o077)
    await setup({
      hasCert:existsSync(join(home,'cert.pem')),
      ask:prompt=>rl.question(prompt),
      run(args){
        const env={HOME:homedir(),PATH:'/usr/bin:/bin'}
        const result=spawnSync(binary,['tunnel',...args],{stdio:'inherit',env})
        if(result.status!==0)throw Error('Ошибка cloudflared '+args[0]+'. Проверьте вывод клиента и инструкцию.')
      },
      save(data){
        if(!existsSync(join(home,data.tunnel+'.json')))throw Error('Не найдены локальные данные указанного туннеля.')
        writeFileSync(configPath,JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'})
        console.log('Настройки сохранены в '+configPath)
      }
    })
    await prepareCloudflare()
    console.log('Проверка пройдена. Запустите make kepos-public.')
  }catch(error){console.error(error.message);process.exitCode=1}
  finally{rl.close()}
}
