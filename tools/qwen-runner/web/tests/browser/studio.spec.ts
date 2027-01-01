import { expect, test as base, type Page } from '@playwright/test'
import { start } from './server.mjs'

const test = base.extend<{ app: Awaited<ReturnType<typeof start>> }>({
  app: async ({ page }, use) => {
    const app = await start()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('dialog', (dialog) => void dialog.accept())
    try {
      await use(app)
    } finally {
      await app.stop()
      expect(errors).toEqual([])
    }
  },
})

async function enter(page: Page, url: string) {
  await page.goto(url)
  await expect(page.locator('#model')).toHaveValue('ollama:fixture')
  await expect(page.locator('#openStudio')).toBeVisible()
}

test('Studio validates, activates, rolls back and previews an isolated NPC draft', async ({ page, app }) => {
  await enter(page, app.url)
  await page.locator('#openStudio').click()
  const studio = page.locator('#agentStudio')
  const button = (name: string) => studio.getByRole('button', { name, exact: true })
  const count = studio.getByLabel('Сколько записей читать')
  await expect(count).toHaveValue('4')
  await expect(studio.locator('.react-flow__node')).toHaveCount(6)
  await expect(studio.locator('.react-flow__edge')).toHaveCount(12)
  const board = studio.locator('.sg-board')
  await expect
    .poll(() =>
      board.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return Array.from(el.querySelectorAll('.sg-step')).every((node) => {
          const n = node.getBoundingClientRect()
          return (
            n.width > 60 && n.left >= r.left && n.top >= r.top && n.right <= r.right && n.bottom <= r.bottom
          )
        })
      }),
    )
    .toBe(true)
  const file = page.waitForEvent('download')
  await button('Экспорт').click()
  const content = await (await file).path()
  await count.fill('9')
  await studio.locator('input[type=file]').setInputFiles(content)
  await expect(count).toHaveValue('4')
  await expect(studio.getByRole('alert')).toHaveCount(0)
  await studio.getByRole('button', { name: /Условие.*branch.contains/ }).click()
  await button('Проверить').click()
  await expect(studio.getByRole('alert')).toBeVisible()
  await button('Отменить правку').click()
  await count.fill('5')
  await button('Проверить').click()
  await expect(studio.getByRole('status')).toContainText('Граф прошёл проверку.')
  await button('Активировать').click()
  await expect(studio.locator('.sg-version')).toContainText('v2')
  const version = studio.getByLabel('Шаблон или версия')
  await version.selectOption('1')
  await expect(count).toHaveValue('4')
  await button('Активировать').click()
  await expect(studio.locator('.sg-version')).toContainText('v3')
  await version.selectOption('npc')
  await expect(studio.locator('.react-flow__node')).toHaveCount(8)
  await expect(button('Активировать')).toHaveCount(0)
  await button('Проверить').click()
  await expect(studio.getByRole('status')).toContainText('Граф прошёл проверку.')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(studio.getByLabel('Выбрать узел')).toBeVisible()
  await expect.poll(() => studio.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
  expect(app.calls).toHaveLength(0)
})

test('personal chat opt-in persists a trace, approves a proposal, compares and forgets', async ({
  page,
  app,
}) => {
  await enter(page, app.url)
  const studio = page.locator('#agentStudio')
  const button = (name: string) => studio.getByRole('button', { name, exact: true })
  const question = 'Запомни, я предпочитаю примеры на Rust'
  await page.getByRole('button', { name: 'Мой ассистент', exact: true }).click()
  await page.fill('#input', question)
  const sent = page.waitForRequest('**/send')
  await page.locator('#input').press('Enter')
  expect((await sent).postDataJSON().assistant).toBe(true)
  await expect(page.locator('#openStudio')).toContainText('1')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.locator('main > header').evaluate((el) => el.clientHeight)).toBeLessThan(72)
  await expect
    .poll(() => page.locator('#bar').evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeLessThan(3)
  await page.setViewportSize({ width: 1340, height: 860 })
  await page.locator('.studio-link').first().click()
  await expect(studio.getByLabel('Позиция в журнале')).toBeEnabled()
  const before = app.calls.length
  await button('Воспроизвести').click()
  await button('Пауза').click()
  expect(app.calls).toHaveLength(before)
  await studio.getByRole('button', { name: /Личная память/ }).click()
  await expect(studio.getByText(question, { exact: true })).toBeVisible()
  await button('Подтвердить').click()
  await expect(button('Забыть')).toBeVisible()
  await button('Запуски').click()
  await button('Сравнить с черновиком').click()
  await expect(studio.getByLabel('Тестовый вопрос')).toHaveValue(question)
  await expect(button('С начала графа')).toHaveCount(0)
  await button('Запуски').click()
  await studio.locator('.sg-event-list button').nth(2).click()
  await button('С этого шага').click()
  await expect(button('С начала графа')).toBeVisible()
  const fork = page.waitForRequest((r) => r.url().endsWith('/studio') && r.postDataJSON().action === 'trial')
  await expect(studio.getByLabel('Тестовый вопрос')).toHaveValue(question)
  await button('Сравнить с исходным ответом').click()
  expect((await fork).postDataJSON()).toMatchObject({ fromSeq: 3, question, parentRunId: expect.any(String) })
  await expect(studio.locator('.sg-columns article')).toHaveCount(2)
  await studio.getByRole('button', { name: /Личная память/ }).click()
  await button('Забыть').click()
  await expect(studio.getByText('Нет подтверждённых записей')).toBeVisible()
  await button('Закрыть').click()
  await page.getByRole('button', { name: 'Чат', exact: true }).click()
  await page.fill('#input', 'Обычный вопрос')
  const ordinary = page.waitForRequest('**/send')
  await page.locator('#input').press('Enter')
  expect((await ordinary).postDataJSON().assistant).toBeUndefined()
})

test('named outputs and trial comparison change neither active version nor memory', async ({ page, app }) => {
  await enter(page, app.url)
  await page.locator('#openStudio').click()
  const studio = page.locator('#agentStudio')
  const output = studio.getByLabel('Найдено · ok')
  await output.selectOption('')
  await expect(studio.locator('.react-flow__edge')).toHaveCount(11)
  await studio
    .locator('[data-id="recall"] .source')
    .first()
    .dragTo(studio.locator('[data-id="answer"] .target'))
  await expect(output).toHaveValue('answer')
  await studio.getByLabel('Выбрать узел').selectOption('answer')
  await studio.getByLabel('Инструкция модели').fill('Отвечай одним предложением.')
  await studio.getByRole('button', { name: 'Испытать' }).click()
  await studio.getByLabel('Тестовый вопрос').fill('Что такое RS-485?')
  await studio.getByRole('button', { name: /Сравнить с активной/ }).click()
  await expect(studio.locator('.sg-columns article')).toHaveCount(2)
  expect(app.calls).toHaveLength(2)
  await expect(studio.locator('.sg-version')).toContainText('v1')
  await studio.getByRole('button', { name: /Личная память/ }).click()
  await expect(studio.getByText('Нет новых предложений')).toBeVisible()
  await expect(studio.getByText('Нет подтверждённых записей')).toBeVisible()
})
