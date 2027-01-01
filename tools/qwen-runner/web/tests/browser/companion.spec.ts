import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { browser } from '../../../../kepos-core/tests/fixtures/browser.mjs'
import { start } from './server.mjs'

async function openCompanions(page: Page, url?: string) {
  if (url) await page.goto(url)
  else await page.reload()
  await expect(page.locator('#model')).toHaveValue('ollama:fixture')
  await page.locator('#openStudio').click()
  const studio = page.locator('#agentStudio')
  await studio.getByRole('button', { name: 'Спутники' }).click()
  const panel = studio.locator('.cp-shell')
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  const create = async (name: string) => {
    await panel.getByLabel('Имя спутника').fill(name)
    await button('Создать спутника').click()
    await expect(panel.getByLabel('Выбрать спутника').locator('option:checked')).toHaveText(name)
  }
  return { studio, panel, button, create }
}

test('companion tuning and a world step survive reopening on a narrow screen without inference', async ({
  page,
}) => {
  const app = await start()
  try {
    const { studio, panel, button, create } = await openCompanions(page, app.url)
    await create('Ива')
    await button('Настроить').click()
    const goal = 'Узнать, как меняются созвездия'
    await panel.getByLabel('Цель').fill(goal)
    await panel.getByLabel('Эмпатия').press('End')
    await panel.getByLabel('Пластичность').press('Home')
    await button('Применить').click()
    await expect(panel.locator('.cp-identity')).toContainText(goal)
    const stepped = page.waitForResponse(
      (response) =>
        response.url().endsWith('/studio') && response.request().postDataJSON().command?.op === 'tick',
    )
    await button('Шаг мира').click()
    const { companion } = await (await stepped).json()
    const event = companion.history.at(-1)
    expect(event.kind).toBe('tick')
    expect(event.before.empathy).toBe(100)
    expect(event.before).toEqual(event.after)
    expect(event.reply).toBeTruthy()
    await expect(panel.locator('.cp-history')).toContainText(event.reply)
    await page.setViewportSize({ width: 390, height: 844 })
    await openCompanions(page)
    await expect(panel.locator('.cp-history')).toContainText(event.reply)
    await expect(panel.locator('[data-kind="tune"] .cp-source')).toHaveText('Вручную')
    await expect(panel.locator('[data-kind="tick"] .cp-source')).toHaveText('Симуляция без модели')
    await expect.poll(() => studio.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
    await expect(panel.getByLabel('Сообщение спутнику')).toBeInViewport()
    await expect(button('Отправить')).toBeInViewport()
    await button('Настроить').click()
    await expect(panel.getByLabel('Цель')).toHaveValue(goal)
    await expect(panel.getByLabel('Эмпатия')).toHaveValue('100')
    await expect(panel.getByLabel('Пластичность')).toHaveValue('0')
    await expect.poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
    expect(app.calls).toHaveLength(0)
    expect(app.count()).toBe(0)
  } finally {
    await app.stop()
  }
})

test('personal quotes stay scoped to one companion and require consent before graph export', async ({
  page,
}) => {
  const home = realpathSync(mkdtempSync('/tmp/kp-'))
  const memory = 'Я люблю живопись'
  const reply = 'А что особенно нравится?'
  const prompts: { content: string; remembered: string[] }[] = []
  function generate(
    _model: string,
    messages: { content: string }[],
    _signal: AbortSignal,
    emit: (content: string) => void,
  ) {
    const input = JSON.parse(messages.at(-1)!.content)
    prompts.push({ content: JSON.stringify(messages), remembered: input.remembered })
    emit(
      JSON.stringify({
        target: 1,
        signal: 'help',
        action: 'ask',
        reply,
        memory: prompts.length === 1 ? memory : '',
      }),
    )
  }
  const app = await browser(home, generate)
  app.resident()
  try {
    const { panel, button, create } = await openCompanions(page, app.url)
    const memories = panel.getByRole('button', { name: /Воспоминания/ })
    const talk = async (message: string) => {
      await panel.getByLabel('Сообщение спутнику').fill(message)
      await button('Отправить').click()
      const turn = panel.locator('.cp-turn[data-kind="talk"]').last()
      await expect(turn).toContainText(message)
      await expect(turn).toContainText(reply)
    }
    const graph = async () => {
      const file = page.waitForEvent('download')
      await button('Скачать граф').click()
      const data = JSON.parse(readFileSync(await (await file).path(), 'utf8'))
      expect(data.nodes.length).toBeGreaterThan(0)
      return JSON.stringify(data)
    }
    await create('Лён')
    await talk(memory + '. Особенно пастель.')
    await expect(panel.locator('.cp-diff')).toContainText('Любопытство +1')
    expect(prompts[0].remembered).toEqual([])
    await memories.click()
    await expect(panel.getByText(memory, { exact: true })).toBeVisible()
    await button('Подтвердить').click()
    await expect(button('Забыть')).toBeVisible()
    await openCompanions(page)
    await expect(panel.locator('.cp-name .cp-source')).toContainText('ollama:fixture')
    await button('Опыт').click()
    await expect(panel.locator('.lab-experience')).toContainText('Последний вывод · ollama:fixture')
    await panel.locator('.lab-experience summary').click()
    await expect(panel.locator('.lab-episode .cp-source')).toContainText('ollama:fixture')
    await memories.click()
    await expect(panel.locator('.cp-note .cp-source')).toContainText(
      'Сохранить предложила модель ollama:fixture',
    )
    const include = panel.getByLabel('Включить подтверждённые записи')
    await expect(include).not.toBeChecked()
    expect(await graph()).not.toContain(memory)
    await include.check()
    const shared = await graph()
    expect(shared).toContain(memory)
    expect(shared).not.toContain('пастель')
    expect(shared).not.toContain(reply)
    await expect(include).not.toBeChecked()
    await button('Разговор').click()
    await talk('Что из моих увлечений ты помнишь?')
    expect(prompts[1].remembered).toEqual([memory])
    await button('Новый спутник').click()
    await create('Вяз')
    await talk('Какую выставку ты бы выбрал?')
    expect(prompts).toHaveLength(3)
    expect(prompts[2].content).not.toContain(memory)
    await memories.click()
    await expect(button('Забыть')).toHaveCount(0)
    await panel.getByLabel('Выбрать спутника').selectOption({ label: 'Лён' })
    await expect(panel.locator('.cp-identity')).toContainText('Лён')
    await memories.click()
    page.once('dialog', (dialog) => void dialog.accept())
    await button('Забыть').click()
    await expect(button('Забыть')).toHaveCount(0)
    await button('Разговор').click()
    await talk('Продолжим общение?')
    expect(prompts[3].remembered).toEqual([])
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('mobile observation stops after six simulated steps or when the user types', async ({ page }) => {
  const app = await start()
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    const { studio, panel, button, create } = await openCompanions(page, app.url)
    await create('Роса')
    await expect(studio.getByRole('button', { name: 'Спутники' })).toBeInViewport({ ratio: 0.95 })
    await button('Показать состояние').click()
    await expect(panel.locator('.cp-traits')).toBeVisible()
    await button('Скрыть состояние').click()
    const steps = panel.locator('.cp-turn[data-kind="tick"]')
    await page.clock.install()
    await button('Наблюдать').click()
    await expect(button('Стоп')).toBeVisible()
    await panel.getByLabel('Сообщение спутнику').fill('Можно вопрос?')
    await expect(button('Наблюдать')).toBeVisible()
    await page.clock.fastForward(60000)
    await expect(steps).toHaveCount(0)
    await button('Наблюдать').click()
    for (let i = 1; i <= 6; i++) {
      await page.clock.fastForward(3100)
      await expect(steps).toHaveCount(i)
    }
    await expect(button('Наблюдать')).toBeEnabled()
    await page.clock.fastForward(60000)
    await expect(steps).toHaveCount(6)
    await expect(panel.getByLabel('Сообщение спутнику')).toHaveValue('Можно вопрос?')
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})
