import { expect, test, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { boot } from '../../../../kepos-core/tests/fixtures/boot.mjs'

const root = fileURLToPath(new URL('../../../../../', import.meta.url))

// Start the release binary with no Node in PATH. The pipe supplies a private
// tab URL on a random loopback port and keeps the interactive launcher off.
async function standalone(home: string, run: (url: URL) => Promise<void>, crash = false) {
  const child = spawn(join(root, 'tools/kepos-core/target/release/kepos-web-host'), ['--pipe'], {
    cwd: root,
    env: { HOME: home, PATH: '' },
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    const { value } = await lines[Symbol.asyncIterator]().next()
    if (!value) throw Error('Rust host failed to open the temporary profile')
    await run(new URL(JSON.parse(value).url))
  } finally {
    if (crash) child.kill('SIGKILL')
    else child.stdin.end()
    try {
      expect(await closed).toEqual(crash ? [null, 'SIGKILL'] : [0, null])
    } finally {
      clearTimeout(timer)
    }
  }
}

async function openBranch(page: Page, url: URL, id: string, branch: string) {
  url.search = new URLSearchParams({ chat: id, branch }).toString()
  await page.goto(url.href)
  await expect(page.locator('html')).toHaveAttribute('data-native', 'true')
  await expect(page.locator('.answer .content').first()).toContainText('Ответ начало')
  expect(new URL(page.url()).hash).toBe('')
}

test('native markdown keeps diagrams in opaque frames and shows source if no renderer is installed', async ({ page }) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  try {
    await standalone(home, async (url) => {
      const saved = await page.request.post(url.origin + '/tree/import', {
        headers: { 'X-Session': url.hash.slice(1), Origin: url.origin },
        data: {
          action: 'saveTemporary',
          turns: [{ model: 'fixture', question: 'Диаграмма',
            answer: 'Ответ начало\n\n$$x^2$$\n\n```mermaid\nflowchart LR\nA-->B\n```' }],
        },
      })
      const frame = await page.request.get(url.origin + '/diagram')
      const installed = /data-entry="[^"]+"/.test(await frame.text())
      const math = (await (await page.request.get(url.origin + '/katex.js')).body()).length > 0
      await openBranch(page, url, (await saved.json()).id, 'root')
      if (math) await expect(page.locator('.answer math')).toHaveCount(1)
      if (installed) {
        await expect(page.frameLocator('iframe.diagram').locator('svg')).toBeVisible()
        const svg = page.frameLocator('iframe.diagram').locator('svg')
        expect(await svg.evaluate(() => window.origin)).toBe('null')
      } else {
        await expect(page.locator('.answer details[open]')).toContainText('flowchart LR')
      }
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('standalone owner offers dictation and keeps the photo after a vision error', async ({ page }) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  try {
    await standalone(home, async (url) => {
      await page.route('**/catalog', async (route) => {
        const json = await (await route.fetch()).json()
        json.models = [{ id: 'ollama:fixture', name: 'fixture' }]
        await route.fulfill({ json })
      })
      await page.route('**/voice/status', (route) => route.fulfill({ json: { available: true } }))
      await page.route('**/send', (route) => route.fulfill({ status: 415, json: {} }))
      await page.goto(url.href)
      await expect(page.locator('.voice-mic')).toBeVisible()
      await page.locator('#chatAttachment').setInputFiles({
        name: 'test.png',
        mimeType: 'image/png',
        buffer: await page.screenshot(),
      })
      await expect(page.locator('.media-preview canvas')).toBeVisible()
      await page.locator('#input').fill('Переведи')
      const request = page.waitForRequest('**/send')
      await page.click('#send')
      expect((await request).postDataJSON()).toMatchObject({
        model: 'ollama:fixture',
        path: [],
        attachment: { kind: 'image', data: expect.stringMatching(/^\/9j\//) },
      })
      await expect(page.locator('#notice')).toContainText('Выберите модель Ollama с поддержкой изображений.')
      await expect(page.locator('#input')).toHaveValue('Переведи')
      await expect(page.locator('.media-preview canvas')).toBeVisible()
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('standalone multi-file review accepts explicit names without opening any model or writing files', async ({ page }) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  try {
    await standalone(home, async (url) => {
      await page.route('**/catalog', async (route) => {
        const json = await (await route.fetch()).json()
        json.models = [{ id: 'llama', name: 'fixture' }]
        await route.fulfill({ json })
      })
      await page.goto(url.href)
      await page.click('#openTasks')
      const panel = page.locator('#taskCenter')
      await panel.getByRole('button', { name: 'Несколько файлов' }).click()
      await panel.getByRole('button', { name: 'Включить режим «Агент»' }).click()
      await panel.getByLabel('Текст задачи').fill('Собери страницу')
      await panel.locator('#fileNames').fill('page.html\nstyle.css')
      const planning = page.waitForResponse('**/file-set')
      await panel.getByRole('button', { name: 'Проверить список' }).click()
      const response = await planning
      expect(response.status()).toBe(200)
      expect(response.request().postDataJSON().request).toMatchObject({ path: [], branch: 'root' })
      expect(await response.json()).toMatchObject({ names: ['page.html', 'style.css'], usage: { calls: 0 } })
      await expect(panel.getByRole('button', { name: 'Подготовить изменения' })).toBeVisible()
      const cancelled = page.waitForResponse('**/file-set')
      await panel.getByRole('button', { name: 'Отменить' }).click()
      expect((await cancelled).request().postDataJSON().action).toBe('discard')
      await expect(panel.getByLabel('Текст задачи')).toHaveValue('Собери страницу')
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('standalone agent accepts a background project inspection from the task center', async ({ page }) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  mkdirSync(join(home, 'example'))
  writeFileSync(join(home, 'example/Cargo.toml'), '[package]')
  try {
    await standalone(home, async (url) => {
      await page.route('**/catalog', async (route) => {
        const response = await route.fetch()
        const json = await response.json()
        json.models = [{ id: 'llama', name: 'fixture' }]
        await route.fulfill({ json })
      })
      await page.goto(url.href)
      await page.click('#openTasks')
      const panel = page.locator('#taskCenter')
      await panel.getByRole('button', { name: 'Выбрать «Агент»' }).click()
      await panel.getByLabel('Текст задачи').fill('а теперь видишь проект?\n~/example')
      await panel.getByRole('button', { name: 'Выполнить в фоне' }).click()
      await expect(panel).toContainText('Задание принято.')
      await page.goto('about:blank')
      const post = async (path: string, data: object) => {
        const response = await page.request.post(url.origin + path, {
          headers: { 'X-Session': url.hash.slice(1), Origin: url.origin },
          data,
        })
        expect(response.status()).toBe(200)
        return response.json()
      }
      const job = async () => (await post('/jobs', { action: 'list' })).jobs[0]
      await expect.poll(async () => (await job()).state).toBe('completed')
      const { id, turn, execution } = await job()
      expect(execution).toMatchObject({ mode: 'agent', operation: 'inspect' })
      const chat = await post('/read', { id, branch: 'root' })
      expect(chat.turns).toHaveLength(1)
      expect(chat.turns[0].id).toBe(turn)
      expect(chat.turns[0].answer).toContain('Cargo.toml')
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('standalone temporary chat reaches history only after explicit save', async ({ page }) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  try {
    await standalone(home, async (url) => {
      await page.route('**/catalog', (route) =>
        route.fulfill({ json: { models: [{ id: 'llama', name: 'llama' }] } }),
      )
      await page.route('**/temporary', (route) =>
        route.fulfill({
          contentType: 'application/x-ndjson',
          body: '{"text":"Приватный ответ"}\n{"id":"temporary"}\n',
        }),
      )
      await page.goto(url.href)
      await page.click('#openTemporary')
      await page.fill('#temporaryChat textarea', 'Сохранить позже')
      await page.press('#temporaryChat textarea', 'Enter')
      await expect(page.locator('#temporaryChat .answer')).toContainText('Приватный ответ')
      const sessions = await page.request.post(url.origin + '/sessions', {
        headers: { 'X-Session': url.hash.slice(1), Origin: url.origin },
        data: {},
      })
      expect(sessions.status()).toBe(200)
      expect(await sessions.text()).not.toContain('Сохранить позже')
      await page.getByRole('button', { name: 'Сохранить в историю' }).click()
      await expect(page.locator('#temporaryChat')).toHaveCount(0)
      await page.reload()
      await expect(page.locator('article.answer .content')).toHaveText('Приватный ответ')
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('standalone editor publishes a code block only after explicit confirmation', async ({ page }) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  try {
    await standalone(home, async (url) => {
      const saved = await page.request.post(url.origin + '/tree/import', {
        headers: { 'X-Session': url.hash.slice(1), Origin: url.origin },
        data: {
          action: 'saveTemporary',
          turns: [
            {
              model: 'fixture',
              question: 'Создай файл ~/demo.py',
              answer: 'Ответ начало\n```python\nprint(123)\n```',
            },
          ],
        },
      })
      await openBranch(page, url, (await saved.json()).id, 'root')
      await page.click('.write-code')
      await expect(page.getByLabel('Имя нового файла')).toHaveValue('~/demo.py')
      expect(existsSync(join(home, 'demo.py'))).toBe(false)
      await page.click('#workFile .primary')
      await expect(page.locator('#workFile h2')).toHaveText('Файл сохранён')
      expect(readFileSync(join(home, 'demo.py'), 'utf8').trim()).toBe('print(123)')
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('standalone library imports a portable tree and removes only the confirmed exchange', async ({
  page,
}) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  try {
    await standalone(home, async (url) => {
      const response = await page.request.post(url.origin + '/tree/import', {
        headers: { 'X-Session': url.hash.slice(1), Origin: url.origin },
        data: {
          format: 'kepos.tree/v1',
          title: 'Проверка',
          branches: [],
          turns: ['начало', 'лишнее', 'итог'].map((text, i) => ({
            id: 't' + i,
            question: text,
            answer: 'Ответ ' + text,
            branch: 'root',
          })),
        },
      })
      expect(response.status()).toBe(200)
      const { id, branch } = await response.json()
      await openBranch(page, url, id, branch)
      await expect(page.locator('article.user')).toHaveCount(3)
      await page.fill('#input', 'Мой черновик')
      await page.locator('.delete-turn').nth(1).click()
      await expect(page.locator('#snippet')).toHaveText('лишнее')
      await page.click('#apply')
      await expect(page.locator('article.answer')).toHaveCount(2)
      await expect(page.locator('#input')).toHaveValue('Мой черновик')
      await page.reload()
      await expect(page.locator('article.answer .content')).toHaveText(['Ответ начало', 'Ответ итог'])
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('queue → standalone Rust → crash → Rust → queue keeps the fork and confirmed work', async ({
  page,
}) => {
  test.skip(process.env.KEPOS_TEST_RUST !== '1', 'Requires the release Rust binaries')
  const home = mkdtempSync('/tmp/kp-')
  const profile = join(home, 'Library/Application Support/QwenRunner')
  const calls: string[] = []
  let queuedHost: Awaited<ReturnType<typeof boot>> | undefined
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 })
    mkdirSync(join(home, 'example'))
    writeFileSync(join(home, 'example/Cargo.toml'), '[package]')
    queuedHost = await boot(home, calls)
    const { id, turn } = await queuedHost.submit('', 'root', 'начало')
    const anchor = { id, branch: 'root', at: turn, side: 'answer', start: 0, quote: 'Ответ' }
    await queuedHost.post('/note', { ...anchor, text: '发现', insight: true })
    const { branch } = await queuedHost.post('/branch', { ...anchor, title: 'Проверка' })
    const interrupted = await queuedHost.submit(id, 'root', 'interrupt')
    await queuedHost.stop(true)

    // Stub only discovery. This exact project query reads a fixture manifest
    // without inference. HTML, session, /read, /turn, stream and DB are real.
    await page.route('**/catalog', (route) =>
      route.fulfill({
        json: {
          models: [{ id: 'ollama:fixture', name: 'fixture' }],
          replyThinking: true,
          turnProtocol: 1,
          agentAvailable: true,
          projectReview: 1,
          ownerTasks: 1,
        },
      }),
    )
    const query = 'а теперь видишь проект?\n~/example'
    const followUp = 'видишь проект?'
    let sends = 0
    page.on('request', (req) => {
      if (['/turn', '/send'].includes(new URL(req.url()).pathname)) sends++
    })
    await standalone(
      home,
      async (url) => {
        await openBranch(page, url, id, branch)
        await expect(page.locator('#model')).toHaveValue('ollama:fixture')
        await page.click('.options-toggle')
        const continuation = page.getByRole('checkbox', { name: 'Продолжать автоматически' })
        await expect(continuation).toBeChecked()
        await continuation.uncheck()
        await page.keyboard.press('Escape')
        const sent = page.waitForRequest((req) => new URL(req.url()).pathname === '/turn')
        const picker = page.locator('.turn-picker')
        await expect(picker).toBeVisible()
        const select = picker.locator('select')
        if (await select.isVisible()) await select.selectOption('agent')
        else await picker.getByRole('button', { name: 'Агент', exact: true }).click()
        await page.fill('#input', query)
        await page.press('#input', 'Enter')
        expect((await sent).postDataJSON().autoContinue).toBe(false)
        await expect(page.locator('.answer .content').last()).toContainText('Cargo.toml')
        await expect(page.locator('.answer .content').last()).toHaveAttribute(
          'data-at',
          /^(?!pending|unsaved).+/,
        )
        // Lose the second response after the real server commits. The browser
        // must recover the saved turn by ID and never retry on reload.
        await page.route(
          '**/turn',
          async (route) => {
            const response = await route.fetch({ maxRetries: 0 })
            expect(response.status()).toBe(200)
            expect(await response.text()).toContain('"type":"result"')
            await route.abort()
          },
          { times: 1 },
        )
        await page.fill('#input', followUp)
        await page.press('#input', 'Enter')
        await expect(page.locator('#notice')).toContainText('Ответ найден в истории.')
        await expect(page.locator('#input')).toHaveValue('')
        await page.reload()
        await expect(page.locator('.answer .content')).toHaveCount(3)
        await expect(page.locator('.answer .content').last()).toContainText('Cargo.toml')
        await expect(page.locator('#input')).toHaveValue('')
        // Lose the receipt lookup too. The next reload must resolve this exact
        // request even though the question repeats the preceding one.
        await page.route('**/receipt', (route) => route.abort(), { times: 1 })
        await page.route(
          '**/turn',
          async (route) => {
            const response = await route.fetch({ maxRetries: 0 })
            expect(await response.text()).toContain('"type":"result"')
            await route.abort()
          },
          { times: 1 },
        )
        if (await select.isVisible()) await select.selectOption('agent')
        else await picker.getByRole('button', { name: 'Агент', exact: true }).click()
        await page.fill('#input', followUp)
        await page.press('#input', 'Enter')
        await expect(page.locator('#input')).toHaveValue(followUp)
        await expect(page.locator('#notice')).toContainText('Результат действия неизвестен')
        await page.reload()
        await expect(page.locator('.answer .content')).toHaveCount(4)
        await expect(page.locator('#notice')).toContainText('Ответ найден в истории.')
        await expect(page.locator('#input')).toHaveValue('')
      },
      true,
    )
    await standalone(home, async (url) => {
      await openBranch(page, url, id, branch)
      await expect(page.locator('.answer .content')).toHaveCount(4)
      await expect(page.locator('.answer .content').last()).toContainText('Cargo.toml')
    })
    expect(sends).toBe(3)

    queuedHost = await boot(home, calls)
    const jobs = await queuedHost.jobs()
    expect(jobs).toContainEqual(
      expect.objectContaining({ requestId: interrupted.requestId, state: 'paused' }),
    )
    expect(jobs).toContainEqual(expect.objectContaining({ turn, state: 'completed' }))
    const fork = await queuedHost.post('/read', { id, branch })
    expect(fork.turns).toMatchObject([
      { id: turn },
      { question: query, execution: { operation: 'inspect' } },
      { question: followUp, execution: { operation: 'inspect' } },
      { question: followUp, execution: { operation: 'inspect' } },
    ])
    expect(fork.notes).toMatchObject([{ insight: true, text: '发现' }])
    // The native chat append and receipt are atomic. Inspect the paused question before removing it.
    const original = await queuedHost.post('/read', { id, branch: 'root' })
    expect(original.turns).toMatchObject([{ id: turn }])
    expect(calls).toEqual(['начало', 'interrupt'])
    await queuedHost.post('/jobs', { action: 'cancel', requestId: interrupted.requestId })
    await queuedHost.post('/jobs', { action: 'remove', requestId: interrupted.requestId })
    await queuedHost.submit(id, 'root', 'продолжение')
    const main = await queuedHost.post('/read', { id, branch: 'root' })
    expect(main.turns).toMatchObject([{ id: turn }, { question: 'продолжение' }])
    expect(calls).toEqual(['начало', 'interrupt', 'продолжение'])
  } finally {
    await queuedHost?.stop()
    rmSync(home, { recursive: true, force: true })
  }
})
