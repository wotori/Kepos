import recipe from '../../kepos-core/src/library/chat-v1.json' with {type:'json'}

export const replyLengths={
  auto:{label:'Авто',tokens:undefined,hint:'На усмотрение модели',instruction:''},
  short:{label:'Кратко',tokens:recipe.tokens.short,hint:'1–3 предложения',
    instruction:recipe.short},
  medium:{label:'Средне',tokens:recipe.tokens.medium,hint:'2–4 абзаца',
    instruction:recipe.medium},
  detailed:{label:'Подробно',tokens:recipe.tokens.detailed,hint:'Разбор с пояснениями',
    instruction:recipe.detailed}
}
/** @typedef {keyof typeof replyLengths} ReplyMode */
/** @typedef {ReplyMode | {mode:ReplyMode, tokens:number}} ReplyLength */
export const maxReplyTokens=replyLengths.detailed.tokens
/** @param {string} id */
export const defaultChatTokens=id=>id.startsWith('ollama:')?2048:3000

/** @param {ReplyLength} [replyLength] */
export function replyChoice(replyLength='auto'){
  const custom=typeof replyLength!=='string'
  if(custom&&(!replyLength||Array.isArray(replyLength)||Object.keys(replyLength).length!==2||
    !Number.isInteger(replyLength.tokens)||replyLength.tokens<1||replyLength.tokens>maxReplyTokens))
    throw Error('replyLength')
  const mode=custom?replyLength.mode:replyLength
  if(typeof mode!=='string'||!Object.hasOwn(replyLengths,mode))throw Error('replyLength')
  return {mode,tokens:custom?replyLength.tokens:undefined}
}

// Only the current system message carries the preference. Never write it into a turn.
/** @param {string} question @param {ReplyLength} [replyLength] */
export function replySettings(question,replyLength='auto'){
  const {mode,tokens}=replyChoice(replyLength)
  const {instruction}=replyLengths[mode]
  const system=prompt(question)+(instruction?' '+instruction:'')
  return {system,maxTokens:tokens??replyLengths[mode].tokens}
}

const graph=new RegExp(recipe.graphRequest,'i')
const diagram=new RegExp(recipe.diagramRequest,'i')
const math=new RegExp(recipe.mathRequest)

/** @param {string} question */
export function replyFormats(question){
  return {plot:graph.test(question),diagram:diagram.test(question),math:math.test(question.toLowerCase())}
}

/** @param {string} question */
export function prompt(question){
  const flags=replyFormats(question)
  return [recipe.base,flags.plot&&recipe.plot,flags.diagram&&recipe.diagram,flags.math&&recipe.math].filter(Boolean).join(' ')
}
