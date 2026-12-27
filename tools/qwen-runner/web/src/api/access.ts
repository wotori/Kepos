// Access authenticates every same-origin request with its own browser cookie.
// Local Kepos, Tailscale and guest requests continue to omit cookies.
export function viaCloudflare() {
  return typeof document !== 'undefined' && document.documentElement.dataset.cloudflare === 'true'
}
export function ownerCredentials(): RequestCredentials {
  return viaCloudflare() ? 'same-origin' : 'omit'
}
