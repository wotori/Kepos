import { expect, test } from '@playwright/test'
import { start } from './server.mjs'

test('personal native browser pairs, reopens and sends without secure-context UUID support', async ({
  page,
}) => {
  const app = await start()
  const id = app.seed(1, 'Личная ветка')
  const url = new URL(app.url)
  try {
    await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }))
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback()
      const response = await route.fetch()
      return route.fulfill({
        response,
        body: (await response.text()).replace('<html ', '<html data-native="true" data-remote="true" '),
      })
    })
    await page.route('**/pair', (route) =>
      route.fulfill({ json: { token: url.hash.slice(1), native: true } }),
    )
    await page.route('**/catalog', (route) =>
      route.fulfill({
        json: {
          models: [{ id: 'ollama:fixture', name: 'ollama:fixture' }],
          replyThinking: true,
          remoteCore: { engine: 'rust', version: 1, treeShape: 1 },
        },
      }),
    )
    await page.route('**/send', (route) =>
      route.fulfill({
        contentType: 'application/x-ndjson',
        body: [{ text: 'Вижу вопрос' }, { id, turn: 'ok' }].map((e) => JSON.stringify(e) + '\n').join(''),
      }),
    )
    await page.goto(app.url)
    await page.fill('#pairCode', '123456789012')
    await page.getByRole('button', { name: 'Открыть Kepos' }).click()
    await expect(page.locator('#input')).toBeVisible()
    await page.reload()
    await page.getByText('Личная ветка', { exact: true }).first().click()
    await expect(page.locator('.answer .content')).toHaveCount(1)
    const sent = page.waitForRequest('**/send')
    await page.fill('#input', 'Ты здесь?')
    await page.locator('#input').press('Enter')
    const data = (await sent).postDataJSON()
    expect(data.path).toEqual(['t0'])
    expect(data.requestId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(data.selection).toBeUndefined()
    await expect(page.locator('.answer .content').last()).toHaveText('Вижу вопрос')
  } finally {
    await app.stop()
  }
})

test('continuation keeps the draft, replaces the partial tip and recovers a lost stream receipt', async ({
  page,
}) => {
  const app = await start()
  const id = app.seed(1, 'Длинный ответ')
  const power = { mode: 'standard', seconds: 1, samples: 0 }
  const before = 'Начало **части'
  let answer = before
  let issued = ''
  let requests = 0
  try {
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback()
      const response = await route.fetch()
      return route.fulfill({
        response,
        body: (await response.text()).replace('<html ', '<html data-native="true" '),
      })
    })
    await page.route('**/catalog', (route) =>
      route.fulfill({ json: { models: [{ id: 'ollama:fixture', name: 'ollama:fixture' }] } }),
    )
    await page.route('**/read', async (route) => {
      const data = await (await route.fetch()).json()
      Object.assign(data.turns[0], {
        answer,
        model: 'ollama:fixture',
        energy: {
          ...power,
          generation: {
            stop: answer === before ? 'budget' : 'stop',
            capacity: 4096,
            calls: [{ input: 20, limit: 64, output: 64 }],
          },
        },
      })
      return route.fulfill({ json: data })
    })
    await page.route('**/continue', (route) => {
      const body = route.request().postDataJSON()
      expect(body).toMatchObject({ id, branch: 'root', path: ['t0'], answer: before })
      issued = body.requestId
      requests++
      answer += ' два**.'
      return route.abort()
    })
    await page.route('**/receipt', (route) => {
      expect(route.request().postDataJSON()).toEqual({ requestId: issued })
      return route.fulfill({ json: { state: 'saved', result: { id, branch: 'root', turn: 't0' } } })
    })
    await page.goto(app.url)
    await page.getByText('Длинный ответ', { exact: true }).first().click()
    const resume = page.getByRole('button', { name: 'Продолжить ответ' })
    await expect(resume).toBeVisible()
    const field = page.locator('#input')
    await field.fill('Мой следующий вопрос')
    await expect(field).toHaveValue('Мой следующий вопрос')
    await resume.click()
    await expect(page.locator('.answer .content strong')).toHaveText('части два')
    await expect(resume).toHaveCount(0)
    await expect(page.locator('.answer')).toHaveCount(1)
    await expect(field).toHaveValue('Мой следующий вопрос')
    expect(requests).toBe(1)
  } finally {
    await app.stop()
  }
})

test('native chat queues only confirmed turns and preserves the draft on a concurrent write', async ({
  page,
}) => {
  const app = await start()
  const id = app.seed(1, 'Общая ветка')
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  try {
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback()
      const response = await route.fetch()
      return route.fulfill({
        response,
        body: (await response.text()).replace('<html ', '<html data-native="true" '),
      })
    })
    await page.route('**/catalog', (route) =>
      route.fulfill({
        json: { models: [{ id: 'ollama:fixture', name: 'ollama:fixture' }], replyThinking: true },
      }),
    )
    const paths: string[][] = []
    const budgets: unknown[] = []
    await page.route('**/send', async (route) => {
      const body = route.request().postDataJSON()
      paths.push(body.path)
      budgets.push(body.budget)
      if (paths.length > 1) return route.fulfill({ status: 409, json: {} })
      await gate
      return route.fulfill({
        contentType: 'application/x-ndjson',
        body: [{ text: 'Ответ получен' }, { id, turn: 'ok' }].map((e) => JSON.stringify(e) + '\n').join(''),
      })
    })
    await page.goto(app.url)
    await page.getByText('Общая ветка', { exact: true }).first().click()
    await expect(page.locator('.answer .content')).toHaveCount(1)
    await expect(page.locator('#openTemporary')).toBeVisible()
    await expect(page.locator('#invite')).toBeHidden()
    await expect(page.locator('#memory')).toBeVisible()
    await expect(page.locator('.delete-turn')).toHaveCount(1)
    await page.click('.options-toggle')
    await page.locator('.generation-budget summary').click()
    await page.getByRole('combobox', { name: 'Контекст', exact: true }).selectOption('4096')
    await page.getByRole('combobox', { name: 'Вызовы', exact: true }).selectOption('2')
    await page.getByRole('combobox', { name: 'Токены на все части', exact: true }).selectOption('2048')
    await page.getByRole('combobox', { name: 'Время генерации, с', exact: true }).selectOption('60')
    await page.keyboard.press('Escape')
    const field = page.locator('#input')
    await field.fill('Первый')
    await field.press('Enter')
    await expect.poll(() => paths).toEqual([['t0']])
    const sent = page.locator('article.user .content').last()
    await expect(sent).toHaveText('Первый')
    await expect(sent).toBeInViewport()
    await expect(page.getByRole('status', { name: 'Проверяю модель…' })).toBeVisible()
    const row = await sent.elementHandle()
    await field.fill('Второй')
    await field.press('Control+Enter')
    await expect(field).toHaveValue('')
    finish()
    await expect.poll(() => paths).toEqual([['t0'], ['t0', 'ok']])
    const limits = { contextTokens: 4096, maxCalls: 2, maxTokens: 2048, maxSeconds: 60 }
    expect(budgets).toEqual([limits, limits])
    await expect(field).toHaveValue('Второй')
    expect(await row!.evaluate((node) => node.isConnected)).toBe(true)
    await expect(page.locator('article.user .content').filter({ hasText: 'Первый' })).toHaveCount(1)
    await expect(page.locator('article.user .content').last()).toHaveText('Второй')
    await expect(page.locator('article.answer').last()).toContainText('[не сохранено]')
    await expect(page.getByRole('status', { name: 'Проверяю модель…' })).toHaveCount(0)
    await expect(page.getByText(/Модель занята или ветка изменилась/)).toBeVisible()
  } finally {
    finish()
    await app.stop()
  }
})

test('native task center hands the visible path to a text-only queue', async ({ page }) => {
  const app = await start()
  const id = app.seed(2, 'Задачи ветки')
  const actions: string[] = []
  try {
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback()
      const response = await route.fetch()
      return route.fulfill({
        response,
        body: (await response.text()).replace('<html ', '<html data-native="true" '),
      })
    })
    await page.route('**/catalog', (route) =>
      route.fulfill({
        json: {
          models: [{ id: 'ollama:fixture', name: 'ollama:fixture' }],
          ownerTasks: 1,
          replyThinking: true,
        },
      }),
    )
    let submission: unknown
    await page.route('**/jobs', (route) => {
      const body = route.request().postDataJSON()
      actions.push(body.action)
      if (body.action === 'submit') {
        submission = body
        return route.fulfill({ json: { job: { state: 'queued' } } })
      }
      return route.fulfill({ json: { jobs: [] } })
    })
    await page.goto(app.url)
    await page.getByText('Задачи ветки', { exact: true }).first().click()
    await expect(page.locator('.answer .content')).toHaveCount(2)
    await page.fill('#input', 'Что дальше?')
    await page.click('#openTasks')
    const panel = page.locator('#taskCenter')
    await expect(panel).not.toContainText('Несколько файлов')
    await expect(panel).not.toContainText('«Агент»')
    await panel.getByText('Выполнить в фоне').click()
    await expect(panel).toContainText('Задание принято.')
    expect(submission).toMatchObject({
      action: 'submit',
      path: ['t0', 't1'],
      request: {
        id,
        branch: 'root',
        protocol: 1,
        model: 'ollama:fixture',
        selection: { mode: 'chat' },
        question: 'Что дальше?',
      },
    })
    expect(actions).not.toContain('inspect')
    await expect(panel.getByLabel('Текст задачи')).toHaveValue('')
  } finally {
    await app.stop()
  }
})
