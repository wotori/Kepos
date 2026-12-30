// Compiled once per test process. No fixture entry points in release binaries.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const core = fileURLToPath(new URL('../..', import.meta.url))
let binary
function executable() {
  if (!binary) {
    const data = execFileSync(
      'cargo',
      [
        'test',
        '--locked',
        '--release',
        '--no-run',
        '--bin',
        'kepos-web-host',
        '--features',
        'browser-fixtures',
        '--message-format=json-render-diagnostics',
      ],
      { cwd: core, encoding: 'utf8', maxBuffer: 16 << 20 },
    )
    binary = data
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((item) => item.executable).executable
  }
  return binary
}
function args(name) {
  return ['--ignored', '--exact', 'native_web::fixtures::' + name, '--nocapture']
}

export async function browser(home, generate, pair = false, sensors = false, editor = undefined) {
  let bin = executable()
  if (sensors) {
    // Test the production sensor protocol using an isolated package layout.
    const target = join(home, 'kepos-test')
    copyFileSync(bin, target, constants.COPYFILE_FICLONE)
    bin = target
    const power = join(home, 'libexec/power')
    mkdirSync(power, { recursive: true })
    writeFileSync(
      join(power, 'sensors.py'),
      `import json, sys
sample = dict(seconds=2, samples=2, source='system', watts=18, wh=0.01, tempC=55)
print(json.dumps(dict(ready=True)))
print(json.dumps(dict(live=sample)))
sys.stdin.read()
print(json.dumps(dict(final=sample)))
`,
    )
  }
  writeFileSync(join(home, '.kepos-browser-test'), '', { mode: 0o600 })
  const models = ['fixture', 'local'].map((name) => ({
    name,
    digest: 'fake-' + name,
    size: 2 ** 30,
  }))
  const releases = []
  let resident = ''
  let probe
  const mock = createServer(async (req, res) => {
    const send = (value) => res.end(JSON.stringify(value))
    const frame = (message) => res.write(JSON.stringify({ message, done: false }) + '\n')
    const stop = new AbortController()
    res.on('close', () => stop.abort())
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const data = JSON.parse(raw || '{}')
      switch (req.url) {
        case '/v1/models':
          return send({ data: [] })
        case '/api/tags':
          return send({ models })
        case '/api/ps':
          if (probe) {
            const wait = probe
            probe = undefined
            wait.entered.resolve()
            await wait.release.promise
          }
          return send({ models: models.filter((m) => m.name === resident) })
        case '/api/show':
          return send({ capabilities: ['completion', 'thinking'] })
        case '/api/generate':
          if (!resident || data.model !== 'fixture' || data.keep_alive !== 0) throw Error('wrong model')
          releases.push('ollama:fixture')
          resident = ''
          return send({ done: true })
        case '/api/chat': {
          const result = await generate(
            'ollama:' + data.model,
            data.messages,
            stop.signal,
            (content) => frame({ content }),
            data.options.num_predict,
            { thinking: (thinking) => frame({ thinking }) },
            data.format,
          )
          return send({
            done: true,
            done_reason: result?.finishReason || 'stop',
            message: { content: '' },
            eval_count: result?.usage ? result.usage.output : 12,
            prompt_eval_count: result?.usage ? result.usage.input : 1024,
          })
        }
        default:
          throw Error('unexpected path')
      }
    } catch (e) {
      if (e.message !== 'offline') console.error(e)
      res.destroy()
    }
  })
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    KEPOS_SENSORS: sensors ? '1' : '0',
    KEPOS_BROWSER_TEST: String(mock.address().port),
    ...(editor
      ? {
          KEPOS_EDITOR_PACK: join(core, 'packs/code.json'),
          KEPOS_EDIT_REVIEW: editor.review || '',
        }
      : {}),
    ...(pair ? { KEPOS_PAIR_TEST: String(pair) } : {}),
  }
  const child = spawn(bin, args('browser'), {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(child, 'close')
  const timer = setTimeout(() => child.kill(), 10000)
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith('{')) continue
      const { url, code, personal } = JSON.parse(line)
      return {
        url,
        personal,
        async post(path, body) {
          const { origin, hash } = new URL(url)
          const response = await fetch(origin + path, {
            method: 'POST',
            headers: {
              Origin: origin,
              'X-Session': hash.slice(1),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: AbortSignal.timeout(320000),
          })
          if (!response.ok) throw Error(path + ' · ' + response.status)
          return (await response.text())
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        },
        pairing: code,
        holdProbe() {
          probe = {
            entered: Promise.withResolvers(),
            release: Promise.withResolvers(),
          }
          return {
            started: probe.entered.promise,
            release: probe.release.resolve,
          }
        },
        releases,
        resident(name = 'fixture') {
          resident = name
        },
        stop(crash = false) {
          mock.close()
          mock.closeAllConnections()
          if (crash) child.kill('SIGKILL')
          else child.stdin.end()
          return closed
        },
      }
    }
    throw Error('test owner could not open temporary profile')
  } catch (e) {
    child.kill()
    mock.close()
    throw e
  } finally {
    clearTimeout(timer)
  }
}

// Synchronous preconditions and assertions. All projections and FTS updates
// use the native SQLite writer, with no fixture routes on the HTTP listener.
export function records(home) {
  const dir = join(home, 'Library/Application Support/QwenRunner/conversations')
  const db = new DatabaseSync(join(dir, 'kepos.sqlite'), {
    readOnly: true,
    timeout: 3000,
  })
  const row = db.prepare('SELECT metadata FROM chats WHERE id=?')
  const write = (change) =>
    execFileSync(executable(), args('seed'), {
      env: { HOME: home },
      input: JSON.stringify(change),
    })
  return {
    close: () => db.close(),
    count: () => db.prepare('SELECT count(*) AS n FROM chats').get().n,
    save(chat) {
      write({
        type: 'document',
        data: JSON.stringify(chat),
        insert: !row.get(chat.id),
        updated: Date.now(),
      })
    },
    projects(rows) {
      write({ type: 'projects', rows })
    },
    read(id) {
      const chat = JSON.parse(row.get(id).metadata)
      for (const table of ['turns', 'notes', 'branches', 'topics']) {
        chat[table] = db
          .prepare('SELECT data FROM ' + table + ' WHERE chat=? ORDER BY position')
          .all(id)
          .map((item) => JSON.parse(item.data))
      }
      return chat
    },
  }
}
