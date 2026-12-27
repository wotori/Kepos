import {randomUUID} from 'node:crypto'
import {conversationFiles} from './kepos/storage.mjs'
import {conversations} from './kepos/conversations.mjs'
export {prompt} from './kepos/prompt.mjs'

// One file per conversation, including all branches and private annotations.
export function history(dir){
  return conversations(conversationFiles(dir),randomUUID)
}
