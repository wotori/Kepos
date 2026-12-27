export const replyLengths={
  auto:{label:'Авто',tokens:undefined,hint:'На усмотрение модели',instruction:''},
  short:{label:'Кратко',tokens:256,hint:'1–3 предложения',
    instruction:'Дай суть в 1–3 предложениях. Сразу начни с ответа.'},
  medium:{label:'Средне',tokens:1024,hint:'2–4 абзаца',
    instruction:'Уложи ответ в 2–4 коротких абзаца. Приведи пример, если он полезен.'},
  detailed:{label:'Подробно',tokens:4096,hint:'Разбор с пояснениями',
    instruction:'Раскрой тему подробно. Объясни ключевые шаги и приведи уместные примеры. Избегай повторов.'}
}
/** @typedef {keyof typeof replyLengths} ReplyMode */
/** @typedef {ReplyMode | {mode:ReplyMode, tokens:number}} ReplyLength */
export const maxReplyTokens=replyLengths.detailed.tokens
/** @param {string} id */
export const defaultChatTokens=id=>id.startsWith('ollama:')?2048:3000

// Only the current system message carries the preference. Never write it into a turn.
/** @param {string} question @param {ReplyLength} [replyLength] */
export function replySettings(question,replyLength='auto'){
  const custom=typeof replyLength!=='string'
  if(custom&&(!replyLength||Array.isArray(replyLength)||Object.keys(replyLength).length!==2||
    !Number.isInteger(replyLength.tokens)||replyLength.tokens<1||replyLength.tokens>maxReplyTokens))
    throw Error('replyLength')
  const mode=custom?replyLength.mode:replyLength
  if(typeof mode!=='string'||!Object.hasOwn(replyLengths,mode))throw Error('replyLength')
  const {instruction,tokens}=replyLengths[mode]
  const system=prompt(question)+(instruction?' '+instruction:'')
  return {system,maxTokens:custom?replyLength.tokens:tokens}
}

export function prompt(question){
  let system='Ты собеседник в Kepos без доступа к инструментам. Отвечай по существу на языке пользователя.'
  if(/график[ауе]?\s+(?:функц|y\s*=|f\s*\(|[a-z]{1,5}\()|(?:постро|нарису|покаж|вывед|начерт)\S*\s+(?:\S+\s+){0,3}график|(?:plot|graph)\s+(?:the |a )?(?:function|[a-z]\s*[=(])/i.test(question))
    system+=' Для запрошенного графика функции одной переменной дай блок кода plot с одной строкой выражения. Допустимы x, pi, e, числа, + - * / ^, скобки, sin, cos, tan, ln, exp, sqrt и abs.'
  if(/(?:нарису|покаж|состав|постро|сдела|созда|изобраз)\S*\s+(?:\S+\s+){0,3}(?:диаграмм|(?:блок[- ])?схем)|(?:draw|show|create)\b.{0,50}(?:diagram|flowchart)|\bmermaid\b/i.test(question))
    system+=' Если пользователь просит диаграмму, оформи её в блоке кода mermaid без ссылок, HTML и настроек.'
  if(/формул|математ|уравнен|интеграл|производн|latex|\\\[/.test(question.toLowerCase()))
    system+=' Формулы оформляй в LaTeX внутри \\( ... \\) или \\[ ... \\].'
  return system
}
