// Access authenticates every same-origin request with its own browser cookie.
// Local Kepos, Tailscale and guest requests continue to omit cookies.
export function viaCloudflare() {
  return typeof document !== 'undefined' && document.documentElement.dataset.cloudflare === 'true'
}
export function ownerCredentials(): RequestCredentials {
  return viaCloudflare() ? 'same-origin' : 'omit'
}

// A trusted Ekza launcher can supply a private, already authenticated
// transport. Neither account cookies nor GPU credentials enter the editor.
declare global {
  interface Window {
    ekzaKepos?: {
      resumeKey?: string
      computer?: string
      request(path: string, data: object, signal?: AbortSignal): Promise<Response>
      leave(): void
    }
  }
}

export function ekzaTransport() {
  if (typeof document === 'undefined' || document.documentElement.dataset.ekza !== 'true') return
  return window.ekzaKepos
}
