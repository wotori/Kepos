import { test, expect } from '@playwright/test'
import { start } from './server.mjs'

test('mobile owner selects, removes, sends and retries one attachment without reusing it', async ({
  page,
}) => {
  const app = await start()
  try {
    await page.setViewportSize({ width: 375, height: 780 })
    await page.route('**/catalog', async (route) => {
      const response = await route.fetch()
      const catalog = await response.json()
      catalog.models[0].id = 'llama'
      await route.fulfill({ response, json: { ...catalog, attachments: { version: 1, pdf: true } } })
    })
    const sent: { kind: string; data: string; first?: number; count?: number }[] = []
    await page.route('**/send', async (route) => {
      const { attachment, ...rest } = route.request().postDataJSON()
      sent.push(attachment)
      if (sent.length === 1) return route.fulfill({ status: 400, json: { error: 'В PDF страниц: 1.' } })
      // The fixture uses a text-only model. Actual media decoding has server tests.
      return route.continue({ postData: JSON.stringify(rest) })
    })
    await page.goto(app.url)
    await expect(page.locator('#model')).toHaveValue('llama')
    await expect(page.locator('#chatAttachment')).toHaveCount(0)
    await page.locator('.options-toggle').click()
    await page.locator('#model').selectOption('ollama:local')
    await page.keyboard.press('Escape')
    const input = page.locator('#chatAttachment')
    const file = page.locator('.media-preview')
    const question = page.locator('#input')
    const chooser = page.waitForEvent('filechooser')
    await page.locator('.attach-media').click()
    await (
      await chooser
    ).setFiles({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-') })
    await page.getByLabel('Со страницы').fill('2')
    await page.getByLabel('Количество страниц').selectOption('1')
    await question.fill('Переведи')
    await page.click('#send')
    await expect(page.locator('#notice')).toContainText('В PDF страниц: 1.')
    await expect(question).toHaveValue('Переведи')
    await expect(page.getByLabel('Со страницы')).toHaveValue('2')
    expect(sent[0]).toMatchObject({ kind: 'pdf', first: 2, count: 1 })
    await page.getByRole('button', { name: 'Убрать вложение' }).click()
    await expect(file).toHaveCount(0)
    await input.setInputFiles({ name: 'scan.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('bad') })
    await expect(page.locator('#notice')).toContainText('Не удалось открыть фото')
    const image = await page.screenshot()
    await input.setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer: image })
    await expect(file.locator('canvas')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
    await page.click('#send')
    await expect(page.locator('#send')).toHaveAttribute('aria-label', 'Отправить')
    await expect(file).toHaveCount(0)
    expect(sent[1].data.startsWith('/9j/')).toBe(true)
    await expect(page.locator('#feed')).toContainText('test.png')
    await question.fill('Дальше')
    const next = page.waitForRequest('**/send')
    await page.click('#send')
    expect((await next).postDataJSON()).not.toHaveProperty('attachment')
  } finally {
    await app.stop()
  }
})
