import { test, expect } from '@playwright/test'
import { start } from './server.mjs'
import { site } from './site.mjs'

test('changing the owner UI preserves the current chat, content, model and draft', async ({ page }) => {
  const app = await start()
  try {
    const id = app.seed(2, 'Новая беседа')
    const link = new URL(app.url)
    link.searchParams.set('chat', id)
    link.searchParams.set('branch', 'root')
    await page.goto(link.href)
    const question = page.locator('.user .content').first()
    await expect(question).toContainText('датчика')
    await page.fill('#input', 'Настройки')
    const url = page.url()
    const content = await question.textContent()
    const model = await page.inputValue('#model')
    await page.click('#settings')
    await page.getByLabel('Язык интерфейса').selectOption('zh-CN')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await expect(page.getByRole('dialog')).toHaveAccessibleName('设置')
    await expect(page.getByText('天空为什么是蓝色的？')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('#settings')).toHaveAccessibleName('设置')
    await expect(page.locator('#input')).toHaveValue('Настройки')
    await expect(page.locator('#model')).toHaveValue(model)
    await expect(page.locator('.chat-open').first()).toContainText('Новая беседа')
    expect(await question.textContent()).toBe(content)
    expect(page.url()).toBe(url)
    await page.click('#openMap')
    await page.getByRole('button', { name: '3D 对话树' }).click()
    await expect(page.locator('.tree-leaf')).toHaveCount(2)
    await page.keyboard.press('Escape')
    await page.reload()
    await expect(page.locator('#settings')).toHaveAccessibleName('设置')
    await page.click('#settings')
    await page.getByLabel('界面语言').selectOption('ru')
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await page.keyboard.press('Escape')
    await expect(page.locator('#settings')).toHaveAccessibleName('Настройки')
    expect(await question.textContent()).toBe(content)
    expect(app.calls).toHaveLength(0)
  } finally {
    app.stop()
  }
})

test('Chinese mobile welcome and tree follow the locale and can switch back without contacting a model', async ({
  browser,
}) => {
  const app = await site()
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 375, height: 812 } })
  try {
    await page.goto(app.url)
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await expect(page.locator('.example-caption p')).toContainText('分形')
    await expect(page.getByRole('button', { name: '连接模型 →' })).toBeVisible()
    await expect(page.locator('.tree-leaf').first()).not.toHaveAttribute('aria-label', /[А-Яа-я]/)
    await page.getByLabel('端口', { exact: true }).fill('2345')
    await page.getByLabel('界面语言').selectOption('ru')
    await expect(page.getByLabel('Порт', { exact: true })).toHaveValue('2345')
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await expect(page.locator('.example-caption p')).toContainText('фракталом')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(app.calls).toHaveLength(0)
  } finally {
    await page.close()
    app.close()
  }
})

test('pairing uses an in-memory selection when the browser denies local storage', async ({ page }) => {
  const app = await start(true)
  try {
    await page.setExtraHTTPHeaders({
      'Tailscale-User-Login': 'owner@example.invalid',
      'X-Forwarded-Host': 'home.example.ts.net:8787',
      'X-Forwarded-Proto': 'https',
    })
    await page.addInitScript(() =>
      Object.defineProperty(window, 'localStorage', {
        get() {
          throw Error('disabled')
        },
      }),
    )
    await page.goto(app.url)
    await page.locator('#pairCode').fill('1234')
    await page.getByLabel('Язык интерфейса').selectOption('zh-CN')
    await expect(page.locator('#pairCode')).toHaveValue('1234')
    await expect(page.locator('#pairing h1')).toHaveText('登录家中电脑')
    await expect(page.locator('#pairing button')).toBeDisabled()
  } finally {
    app.stop()
  }
})

test('file set diagnostics preserve the filename, hide drafts and explain a repeated Rust set', async ({
  page,
}) => {
  const app = await start()
  try {
    await page.addInitScript(() => localStorage.setItem('kepos.language', 'zh-CN'))
    await page.goto(app.url)
    await expect(page.locator('#model')).toHaveValue('llama')
    await page.fill('#input', 'Сделай повтор JSON')
    await page.click('#openTasks')
    const panel = page.locator('#taskCenter')
    await panel.getByText('多个文件').click()
    await panel.getByText('开启「智能体」模式').click()
    await panel.getByText('推荐文件').click()
    await expect(panel.locator('#fileNames')).toHaveValue('main.py\nhelper.py')
    await panel.locator('#fileNames').fill('theme.json\nlabels.json')
    await panel.getByRole('button', { name: '准备修改' }).click()
    const alert = panel.getByRole('alert')
    await expect(alert).toContainText('theme.json · JSON 语法错误。')
    if (process.env.KEPOS_TEST_RUST === '1') await expect(alert).toContainText('已停止自动修复')
    await expect(panel).not.toContainText('private')
    await expect(panel.locator('details')).toHaveCount(0)
    expect(app.count()).toBe(0)
  } finally {
    app.stop()
  }
})
