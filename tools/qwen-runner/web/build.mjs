// Called by both the double-click launcher and make. Reuse a complete build
// offline. A changed lockfile always gets the matching tools before compilation.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = fileURLToPath(new URL('.', import.meta.url))
process.chdir(root)
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 12)) throw Error('Для Kepos нужен Node.js 22.12 или новее.')

function digest(files) {
  const hash = createHash('sha256')
  for (const file of files.sort()) hash.update(file).update('\0').update(readFileSync(file)).update('\0')
  return hash.digest('hex')
}
function files(folder) {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}
const deps = digest(['package.json', 'package-lock.json'])
const sources = digest([
  ...files('src'),
  ...files('../../kepos-core/scenes'),
  ...files('public'),
  'index.html',
  'guest.html',
  'site.html',
  ...readdirSync('../tree')
    .filter((name) => /\.(mjs|ts)$/.test(name) || name === 'package.json')
    .map((name) => join('../tree', name)),
  '../client/tree-transfer.mjs',
  '../client/links.mjs',
  '../client/markers.mjs',
  '../client/conversations.mjs',
  '../client/directions.mjs',
  '../../kepos-core/src/library/rules.json',
  '../../kepos-core/src/library/chat-v1.json',
  '../client/repository.mjs',
  '../client/projects.mjs',
  '../client/subtree.mjs',
  '../client/prompt.mjs',
  '../client/file-request.mjs',
  '../client/strategy-settings.mjs',
  '../client/turn-protocol.mjs',
  '../client/action-intent.mjs',
  '../client/python-traceback.mjs',
  '../../kepos-core/src/library/power.json',
  '../client/reflection.mjs',
  '../client/ideas.mjs',
  '../client/excerpt.mjs',
  '../titles.mjs',
  'build.mjs',
  'tsconfig.json',
])
const stamp = 'dist/build.json'
const packages = 'node_modules/.kepos-deps'
const apps = ['owner', 'guest', 'site']
function current() {
  try {
    const info = JSON.parse(readFileSync(stamp, 'utf8'))
    return (
      info.deps === deps &&
      info.sources === sources &&
      info.output === digest(files('dist').filter((file) => file !== stamp))
    )
  } catch {
    return false
  }
}

if (process.argv.includes('--ensure') && current()) process.exit(0)
if (
  !existsSync(packages) ||
  readFileSync(packages, 'utf8') !== deps ||
  !existsSync('node_modules/.bin/tsc') ||
  !existsSync('node_modules/.bin/vite')
) {
  const cache = join(homedir(), 'Library', 'Caches', 'Kepos', 'npm')
  console.log('Kepos · Устанавливаю зависимости интерфейса из package-lock.json…')
  execFileSync(
    process.env.npm_execpath ? process.execPath : 'npm',
    [
      ...(process.env.npm_execpath ? [process.env.npm_execpath] : []),
      'ci',
      '--cache',
      cache,
      '--prefer-offline',
      '--include=dev',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
    ],
    { stdio: 'inherit' },
  )
  writeFileSync(packages, deps)
}
console.log('Kepos · Проверяю TypeScript и собираю интерфейс…')
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'], { stdio: 'inherit' })
const { build } = await import('vite')
// Keep the MIT notice in the distributed map code, independently of the UI link.
const flowLicense = readFileSync('node_modules/@xyflow/react/LICENSE', 'utf8')
for (const app of apps) {
  const site = app === 'site'
  await build({
    base: site ? './' : '/',
    root,
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    build: {
      copyPublicDir: site,
      target: 'es2022',
      modulePreload: false,
      outDir: 'dist/' + app,
      rolldownOptions: {
        input: join(root, app === 'owner' ? 'index.html' : app + '.html'),
        output: {
          // Keep the catalog cacheable independently of the React entry point.
          codeSplitting: { groups: [{ name: 'zh-CN', test: /\/i18n\/zh-CN\.json$/ }] },
          postBanner: (chunk) =>
            chunk.moduleIds.some((id) => id.includes('/@xyflow/react/')) ? '/*!\n' + flowLicense + '*/' : '',
        },
        onLog(level, log, report) {
          // These directives apply before bundling. Both entry points run entirely in the browser.
          if (
            log.code === 'MODULE_LEVEL_DIRECTIVE' &&
            (log.message.includes('"use client" in "node_modules/@xyflow/react/') ||
              log.message.includes('"use no memo" in "node_modules/react-compiler-runtime/'))
          )
            return
          report(level, log)
        },
      },
    },
  })
}
renameSync('dist/site/site.html', 'dist/site/index.html')
writeFileSync('dist/site/.nojekyll', '')
// The sandbox has an opaque origin and uses a classic script with no app imports.
await build({
  root,
  configFile: false,
  envDir: false,
  logLevel: 'warn',
  build: {
    copyPublicDir: false,
    target: 'es2022',
    modulePreload: false,
    outDir: 'dist/frame',
    rolldownOptions: {
      input: join(root, 'src/markdown/diagram-frame.ts'),
      output: { format: 'iife', entryFileNames: 'diagram.js' },
    },
  },
})
const output = digest(files('dist').filter((file) => file !== stamp))
writeFileSync(stamp, JSON.stringify({ sources, deps, output }))
