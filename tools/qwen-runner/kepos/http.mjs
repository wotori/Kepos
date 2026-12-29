// The two listeners share wire formats, never credentials or routing tables.
export function json(res,status,body={}){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
  res.end(JSON.stringify(body))
}
export function stream(res){
  res.socket?.setNoDelay(true)
  res.writeHead(200,{
    'Content-Type':'application/x-ndjson; charset=utf-8',
    'Cache-Control':'no-store, no-transform',
    'X-Accel-Buffering':'no'
  })
  res.flushHeaders()
  return event=>res.write(JSON.stringify(event)+'\n')
}
export async function readBody(req,limit){
  let raw=''
  req.setEncoding('utf8')
  for await(const part of req){
    raw+=part
    if(raw.length>limit)throw new RangeError('body')
  }
  const data=JSON.parse(raw)
  if(!data||typeof data!=='object'||Array.isArray(data))throw Error('body')
  return data
}

export function failure(res,error){
  if(res.destroyed||res.writableEnded)return
  if(!res.headersSent){
    if(error.code==='storage'||error.code==='outcome_unknown')
      return json(res,400,{code:error.code,error:failureMessage(error)})
    const tooLarge=error instanceof RangeError&&error.message==='body'
    return json(res,tooLarge?413:error.message==='context'?422:400)
  }
  res.end(JSON.stringify({error:failureMessage(error)})+'\n')
}

export function failureMessage(error){
  return ['ENOENT','branch','stale'].includes(error.code||error.message)?'Беседа была изменена или удалена. Обновите историю.':
    error.code==='outcome_unknown'?'Сохранение не подтверждено. Проверьте историю перед повтором.':
    error.code==='storage'?'Не удалось записать изменения. Проверьте место на диске и доступность базы Kepos.':
    error.message==='context'?'Сократите вопрос или начните новую беседу.':
    error.message==='stream_limit'?'Сервер модели превысил лимит потоковых данных. Уменьшите длину ответа.':
    error.message==='interrupted'?'Соединение с моделью прервалось до завершения ответа.':
    error.message==='thinking_only'?'Модель завершила размышления без ответа. Увеличьте лимит токенов или отключите размышления в настройках агента.':
    error.message==='model_changed'?'Модель llama.cpp была выгружена или заменена. Обновите список и выберите модель заново.':
    error.message==='vision'?'Модель не поддерживает изображения. Выберите модель с поддержкой зрения, например Gemma 4.':
    error.message==='compute'?'Ошибка вычисления. Перезапустите локальный сервер модели.':
    'Модель не ответила. Проверьте сервер и доступность модели.'
}
