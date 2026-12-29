import { fileURLToPath } from 'node:url'

export const binary =
  fileURLToPath(new URL('../../kepos-core/target/release/kepos-core', import.meta.url)) +
  (process.platform === 'win32' ? '.exe' : '')
export const maxBytes = 256 * 1024 // UTF-8 bytes per JSON value, excluding the final LF
export const isEvent = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  typeof value.type === 'string' &&
  value.type.trim().length > 0

// Neither parse errors (which may quote the source) nor subprocess diagnostics
// belong in a conversation, a progress event or the durable task journal.
export class CoreTransportError extends Error {
  constructor() {
    super('Не удалось связаться с ядром Kepos. Проверьте сборку Rust.')
    this.name = 'CoreTransportError'
  }
}

export function launchCore(launch, mode) {
  try {
    return launch(binary, [mode], {
      shell: false,
      windowsHide: true,
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    throw new CoreTransportError()
  }
}

export function verifyFeatures(reply, sessions = false) {
  const required = [
    'edit',
    'generate',
    'lineage',
    'shape',
    'reserve',
    'recall',
    'admit',
    'plan',
    'workflow',
    'review_workflow',
    'intent',
    'parse_instruction',
    'adaptive_context',
    'skills',
    'reader_packs',
    'edit_review',
    'agent_prompts',
    'edit_memory',
    'edit_checklist',
    'chat_plan',
    'batch',
    'compare_screen',
    'compare_output',
    'recover',
    'queue_control',
    'schedule',
    'resolve',
    'observe',
    'inference',
    'provider_stream',
    'reflect',
    'partition',
  ]
  if (sessions) required.push('sessions')
  if (
    reply.type !== 'capabilities' ||
    Object.keys(reply).length !== 2 ||
    !Array.isArray(reply.features) ||
    !reply.features.every((feature) => typeof feature === 'string') ||
    !required.every((feature) => reply.features.includes(feature))
  )
    throw new CoreTransportError()
}
