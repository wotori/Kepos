// Set by the dedicated local Rust host. Only governs presentation. The
// server enforces the route allowlist and validates every request itself.
export const nativeHost =
  typeof document !== 'undefined' && document.documentElement?.dataset?.native === 'true'

// MagicDNS over HTTP has getRandomValues, but randomUUID requires a secure context.
export function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (b, i) =>
    ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0'),
  ).join('')
}
