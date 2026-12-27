// This module is shared with the web client. Keep server code and prompts out of it.
/** @typedef {{strategy:'repair'|'once'|'chat', maxRepairs:number, checkSeconds:number, thinking:boolean}} AgentSettings */
export const checkDurations = Object.freeze([1, 2, 3, 5])
export const maxRepairs = 5
// Keep short replies and low-power profiles available even on reasoning models.
export const minThinkingTokens = 1024
export const maxThinkingChars = 16384
/** @type {Readonly<AgentSettings>} */
export const defaultAgent = Object.freeze({
  strategy: 'repair',
  maxRepairs: 1,
  checkSeconds: 2,
  thinking: true,
})

/**
 * Snapshot user preferences at submission and revalidate on the owner server.
 * Never accept a module path, prompt, arbitrary command or an unlimited loop.
 * @param {unknown} [value]
 * @returns {AgentSettings}
 */
export function agentSettings(value = defaultAgent) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('strategy' in value) ||
    !('maxRepairs' in value) ||
    !('checkSeconds' in value) ||
    Object.keys(value).some((key) => !Object.hasOwn(defaultAgent, key))
  )
    throw Error('agent')
  const { strategy, maxRepairs: count, checkSeconds } = value
  const thinking = 'thinking' in value ? value.thinking : defaultAgent.thinking
  if (
    typeof thinking !== 'boolean' ||
    (strategy !== 'repair' && strategy !== 'once' && strategy !== 'chat') ||
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > maxRepairs ||
    typeof checkSeconds !== 'number' ||
    !checkDurations.includes(checkSeconds)
  )
    throw Error('agent')
  return { strategy, maxRepairs: count, checkSeconds, thinking }
}
