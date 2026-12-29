import { expect, test } from '@playwright/test'
import { start } from './server.mjs'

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
      route.fulfill({ json: { models: [{ id: 'llama', name: 'llama' }], replyThinking: true } }),
    )
    const paths: string[][] = []
    await page.route('**/send', async (route) => {
      const body = route.request().postDataJSON()
      paths.push(body.path)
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
    for (const selector of ['#invite', '#memory', '#openTemporary', '.delete-turn'])
      await expect(page.locator(selector)).toBeHidden()
    const field = page.locator('#input')
    await field.fill('Первый')
    await field.press('Enter')
    await expect.poll(() => paths).toEqual([['t0']])
    await field.fill('Второй')
    await field.press('Control+Enter')
    await expect(field).toHaveValue('')
    finish()
    await expect.poll(() => paths).toEqual([['t0'], ['t0', 'ok']])
    await expect(field).toHaveValue('Второй')
    await expect(page.getByText(/Модель занята или ветка изменилась/)).toBeVisible()
  } finally {
    finish()
    app.stop()
  }
})
