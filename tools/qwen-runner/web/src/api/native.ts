// Set by the dedicated local Rust host. Only governs presentation. The
// server enforces the route allowlist and validates every request itself.
export const nativeHost =
  typeof document !== 'undefined' && document.documentElement?.dataset?.native === 'true'
