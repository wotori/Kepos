import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { start } from './server.mjs'

test('phone uses the agent only on a compatible personal host and always opens in Chat', async ({ page }) => {
  const app = await start()
  const url = new URL(app.url)
  try {
    await page.setViewportSize({ width: 360, height: 780 })
    await page.route(url.origin + '/', async (route) => {
      const response = await route.fetch()
      const html = (await response.text()).replace(
        '<html ',
        '<html data-ekza="true" data-remote="true" data-private-gpu="true" ',
      )
      await route.fulfill({ response, body: html })
    })
    await page.addInitScript((session) => {
      window.ekzaKepos = {
        computer: 'Тестовый Mac',
        leave() {},
        async request(path, data, signal) {
          const response = await fetch(path, {
            method: 'POST',
            headers: { 'X-Session': session, 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
            signal,
          })
          if (path === '/catalog' && sessionStorage.getItem('compatible'))
            return Response.json({ ...(await response.json()), agentScope: 'branch' })
          return response
        },
      }
    }, url.hash.slice(1))
    const actions: string[] = []
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname
      if (['/turn', '/send', '/files', '/file-set', '/jobs'].includes(path)) actions.push(path)
    })
    await page.goto(url.origin)
    await expect(page.locator('#model')).toHaveValue('ollama:fixture')
    await expect(page.locator('.turn-picker')).toHaveCount(0)
    await page.evaluate(() => sessionStorage.setItem('compatible', 'yes'))
    await page.reload()
    const mode = page.locator('.turn-picker select')
    await expect(mode).toHaveValue('chat')
    await expect(page.locator('.file-open')).toHaveCount(0)
    await mode.selectOption('agent')
    const scope = page.locator('.turn-scope')
    await expect(scope).toHaveText('Тестовый Mac · Папка ветки')
    await page.fill('#input', 'Создай файл ~/demo.py')
    await expect(scope).toContainText('Укажите имя без пути')
    await page.fill('#input', 'Создай файл demo.py без запуска')
    await page.click('#send')
    await expect(scope).toContainText('demo.py')
    await expect(page.locator('article.answer .content')).toContainText('Создал')
    const path = join(
      app.dir,
      'Library/Application Support/QwenRunner/conversations/files',
      new URL(page.url()).searchParams.get('chat')!,
      'root',
      'demo.py',
    )
    expect(readFileSync(path, 'utf8')).toBe('print(1)\n')
    await page.fill('#input', 'Исправь программу без запуска')
    await page.click('#send')
    await expect(page.locator('article.answer .content').last()).toContainText('Обновил')
    expect(readFileSync(path, 'utf8')).toBe('print(2)\n')
    await page.getByRole('button', { name: 'Отключить файл' }).click()
    await expect(scope).toHaveText('Тестовый Mac · Папка ветки')
    await mode.selectOption('chat')
    await page.fill('#input', 'Создай файл abc.py')
    await page.click('#send')
    await expect(page.locator('article.answer .content').last()).toContainText('Интерфейс')
    expect(actions).toEqual(['/turn', '/turn', '/send'])
  } finally {
    await app.stop()
  }
})
