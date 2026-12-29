// Shared client settings use only the public reply threshold from the recipe.
import recipe from '../../kepos-core/src/library/chat-v1.json' with { type: 'json' }
/** @typedef {{strategy:'repair'|'once'|'chat', maxRepairs:number, checkSeconds:number, thinking:boolean, editProfile?:'classic-v1'|'precise-v1'|'memory-v1'|'plan-v1', draftProfile?:'classic-v1'|'compact-v1'}} AgentSettings */
export const editProfiles = Object.freeze(['classic-v1', 'precise-v1', 'memory-v1', 'plan-v1'])
export const draftProfiles = Object.freeze(['classic-v1', 'compact-v1'])
export const checkDurations = Object.freeze([1, 2, 3, 5])
export const maxRepairs = 5
// Keep short replies and low-power profiles available even on reasoning models.
export const minThinkingTokens = recipe.minThinkingTokens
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
    Object.keys(value).some(
      (key) => key !== 'editProfile' && key !== 'draftProfile' && !Object.hasOwn(defaultAgent, key),
    )
  )
    throw Error('agent')
  const { strategy, maxRepairs: count, checkSeconds } = value
  const thinking = 'thinking' in value ? value.thinking : defaultAgent.thinking
  const editProfile = 'editProfile' in value ? value.editProfile : undefined
  const draftProfile = 'draftProfile' in value ? value.draftProfile : undefined
  if (
    typeof thinking !== 'boolean' ||
    (editProfile !== undefined &&
      editProfile !== 'classic-v1' &&
      editProfile !== 'precise-v1' &&
      editProfile !== 'memory-v1' &&
      editProfile !== 'plan-v1') ||
    (draftProfile !== undefined && draftProfile !== 'classic-v1' && draftProfile !== 'compact-v1') ||
    (strategy !== 'repair' && strategy !== 'once' && strategy !== 'chat') ||
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > maxRepairs ||
    typeof checkSeconds !== 'number' ||
    !checkDurations.includes(checkSeconds)
  )
    throw Error('agent')
  return {
    strategy,
    maxRepairs: count,
    checkSeconds,
    thinking,
    ...(editProfile ? { editProfile } : {}),
    ...(draftProfile ? { draftProfile } : {}),
  }
}
