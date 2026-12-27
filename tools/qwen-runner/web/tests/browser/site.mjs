import { createServer } from 'node:http'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    port: server.address().port,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
export async function site() {
  const folder = fileURLToPath(new URL('../../dist/site/', import.meta.url))
  const base = '/vibe-reactor-console/'
  const assets = new Map(
    ['index.html', 'kepos.svg', ...readdirSync(join(folder, 'assets')).map((name) => 'assets/' + name)].map(
      (name) => [base + name, readFileSync(join(folder, name))],
    ),
  )
  const requests = []
  const server = await listen((req, res) => {
    requests.push([req.method, req.url])
    const name = req.url === base ? base + 'index.html' : req.url
    const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[
      name.split('.').at(-1)
    ]
    if (!type || !assets.has(name) || req.method !== 'GET') {
      res.writeHead(404)
      res.end()
      return
    }
    res.setHeader('Content-Type', type)
    res.end(assets.get(name))
  })
  const calls = []
  const model = await listen(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', server.origin)
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push({ url: req.url, auth: req.headers.authorization, body })
    if (req.url === '/api/tags')
      return res.end(
        JSON.stringify({ models: [{ name: 'demo' }, { name: 'private:cloud' }, { name: 'demo2' }] }),
      )
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'example' }] }))
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\r\n\r\n')
      return res.end('data: [DONE]\n\n')
    }
    if (req.url !== '/api/chat') {
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    if (JSON.parse(body).options?.num_predict === 384) {
      const content = JSON.stringify([{ text: 'Проверка модели', quote: '**Тест** завершён' }])
      return res.end(JSON.stringify({ message: { content }, done: true }))
    }
    res.write('{"message":{"content":"**Тест**"}}\n')
    res.end(JSON.stringify({ message: { content: ' завершён\n\n```plot\ncos(x)\n```' }, done: true }))
  })
  return {
    url: server.origin + base,
    model,
    calls,
    requests,
    close() {
      server.close()
      model.close()
    },
  }
}
