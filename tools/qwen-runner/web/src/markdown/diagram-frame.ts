// This document runs in an isolated origin without storage or API access.
type Renderer = {
  initialize: (options: object) => void
  render: (id: string, source: string) => Promise<{ svg: string }>
}
declare global {
  interface Window {
    mermaid?: Renderer
  }
}
function renderer(value: unknown): value is Renderer {
  const candidate = value as Partial<Renderer> | null
  return typeof candidate?.initialize === 'function' && typeof candidate?.render === 'function'
}
const notify = (data: object) => parent.postMessage(data, location.origin)
window.addEventListener(
  'message',
  async (event) => {
    if (event.source !== parent || event.origin !== location.origin) return
    try {
      const { code, dark, background } = event.data
      document.documentElement.style.backgroundColor = background
      document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
      const entry = document.body.dataset.entry
      if (
        !entry ||
        typeof code !== 'string' ||
        code.length > 12000 ||
        /%%\s*{|^\s*---|^\s*click\b|<\s*\/?[a-z]/im.test(code)
      )
        throw Error()
      const runtime =
        window.mermaid ||
        Object.values(await import(/* @vite-ignore */ location.origin + '/mermaid/' + entry)).find(renderer)
      if (!runtime) throw Error()
      runtime.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: dark ? 'dark' : 'neutral',
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        maxEdges: 150,
        maxTextSize: 12000,
        suppressErrorRendering: true,
      })
      const { svg } = await runtime.render('diagram', code)
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
      const root = doc.documentElement
      if (
        root.localName !== 'svg' ||
        root.querySelector('script,iframe,object,image,foreignObject,animate,set')
      )
        throw Error()
      for (const el of [root, ...root.querySelectorAll('*')]) {
        for (const attr of [...el.attributes])
          if (/^on/i.test(attr.name) || (attr.localName === 'href' && !attr.value.startsWith('#')))
            el.removeAttribute(attr.name)
      }
      document.body.replaceChildren(root)
      new ResizeObserver(() =>
        notify({ height: Math.ceil(root.getBoundingClientRect().height) + 10 }),
      ).observe(root)
    } catch {
      notify({ failed: true })
    }
  },
  { once: true },
)
notify({ ready: true })

export {}
