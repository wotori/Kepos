import { test, expect } from '@playwright/test'
import { site } from './site.mjs'

test('static site connects only on request, isolates tabs and sends no messages to the host', async ({
  page,
  context,
}) => {
  const app = await site()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  try {
    await page.goto(app.url)
    await expect(page.locator('.tree-leaf')).toHaveCount(19)
    expect(app.calls).toHaveLength(0)
    await page.getByLabel('Порт').fill(String(app.model.port))
    await page.locator('.connect .primary').click()
    await expect(page.locator('#model option')).toHaveCount(2)
    await expect(page.locator('#invite,#settings,#memory')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Графики', exact: true })).toHaveCount(0)
    await page.selectOption('#model', 'demo2')
    await page.fill('#input', 'Первая беседа')
    await page.press('#input', 'Enter')
    await expect(page.locator('.answer strong')).toHaveText('Тест')
    await expect(page.locator('#openMap')).toBeEnabled()
    expect(JSON.parse(app.calls[1].body).model).toBe('demo2')
    await page.click('.answer .plot-button')
    await expect(page.locator('#expression')).toHaveValue('cos(x)')
    await page.keyboard.press('Escape')
    await page.click('#openMap')
    await page.getByRole('button', { name: 'Дерево 3D' }).click()
    await expect(page.locator('.tree-leaf')).toHaveCount(1)
    await page.getByRole('button', { name: 'Создать ветку' }).click()
    await page.fill('#value', 'Изучить деталь')
    await page.press('#value', 'Enter')
    await expect(page.locator('.tree')).toHaveCount(2)
    await expect(page.locator('.answer strong')).toHaveCount(2)
    expect(app.calls[2].body).toContain('Первая беседа')
    const other = await context.newPage()
    await other.goto(app.url)
    await expect(other.locator('.connect')).toBeVisible()
    expect(app.calls).toHaveLength(3)
    await other.close()
    await page.click('#connection')
    await page.locator('.connect select').selectOption('studio')
    await page.getByLabel('Порт').fill(String(app.model.port))
    await page.locator('[type=password]').fill('demo-key')
    await page.locator('.connect .primary').click()
    await expect(page.locator('#model')).toHaveValue('example')
    await page.fill('#input', 'Продолжаем')
    await page.press('#input', 'Enter')
    await expect(page.locator('.answer').last()).toContainText('Hello')
    expect(app.calls.at(-1).auth).toBe('Bearer demo-key')
    await page.reload()
    await expect(page.locator('.connect')).toBeVisible()
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0])
    expect(app.requests.every(([method, url]: string[]) => method === 'GET' && !url.includes('?'))).toBe(true)
    expect(errors).toEqual([])
  } finally {
    app.close()
  }
})
