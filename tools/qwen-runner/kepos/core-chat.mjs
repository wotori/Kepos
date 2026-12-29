// The private host detects presentation requests locally. No user text,
// model identifier, credentials, file path or transcript crosses this API.
import { availableParallelism } from 'node:os'
import { replyChoice, replyFormats, replyLengths } from './prompt.mjs'
import { minThinkingTokens } from './strategy-settings.mjs'
import { budget } from './power.mjs'
import { CoreTransportError } from './core-transport.mjs'

export async function nativeReply(request, data, question, cpus = availableParallelism()) {
  const { mode: length, tokens } = replyChoice(data.replyLength)
  const requested = tokens ?? replyLengths[length].tokens
  // The host enforces the user's resource ceilings even with a mismatched binary.
  const allowed = budget(data.power, requested, cpus)
  const preview = (data.selection ? data.thinking : data.agent?.thinking) === true
  const quiet = !data.selection && data.replyThinking === true
  const thinking = preview ? 'preview' : quiet ? 'quiet' : 'off'
  const { type, plan } = await request({
    type: 'chat_plan',
    preferences: {
      formats: replyFormats(question),
      length,
      tokens: tokens ?? null,
      power: allowed.mode,
      cpus,
      thinking,
    },
  })
  if (
    type !== 'chat_ready' ||
    !plan ||
    typeof plan.system !== 'string' ||
    !plan.system.trim() ||
    plan.system.length > 4096 ||
    plan.requested !== (requested ?? null) ||
    plan.power !== allowed.mode ||
    plan.limit !== (allowed.limit ?? null) ||
    plan.threads !== (allowed.threads ?? null) ||
    plan.thinking !== ((allowed.limit ?? Infinity) >= minThinkingTokens ? thinking : 'off')
  )
    throw new CoreTransportError()
  return {
    system: plan.system,
    maxTokens: plan.requested ?? undefined,
    reply: {
      power: { mode: plan.power, limit: plan.limit ?? undefined, threads: plan.threads ?? undefined },
      preview: plan.thinking === 'preview',
      quietThinking: plan.thinking === 'quiet',
    },
  }
}
