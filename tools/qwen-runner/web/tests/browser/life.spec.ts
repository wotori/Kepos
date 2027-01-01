import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync, realpathSync, readFileSync, rmSync } from 'node:fs'
import { browser } from '../../../../kepos-core/tests/fixtures/browser.mjs'
import { start } from './server.mjs'

async function open(page: Page, url: string) {
  await page.goto(url)
  await expect(page.locator('#model')).toHaveValue('ollama:fixture')
  await page.locator('#openStudio').click()
  const studio = page.locator('#agentStudio')
  const button = (name: string) => studio.getByRole('button', { name, exact: true })
  const add = async (name: string) => {
    await studio.getByLabel('Имя спутника').fill(name)
    await button('Создать спутника').click()
  }
  return { studio, button, add }
}

test('server keeps running across reload; replay, branch and compare from a saved event', async ({
  page,
}) => {
  test.setTimeout(45000)
  const home = realpathSync(mkdtempSync('/tmp/kp-'))
  const inputs: string[] = []
  const app = await browser(
    home,
    (_model: string, messages: { content: string }[], _signal: AbortSignal, emit: (s: string) => void) => {
      inputs.push(messages.at(-1)!.content)
      emit(
        JSON.stringify({
          target: 'human',
          action: 'ask',
          gesture: 'wave',
          dx: 0,
          dz: 0,
          reply: 'Локальная версия.',
        }),
      )
    },
  )
  app.resident()
  try {
    const { studio, button, add } = await open(page, app.url)
    await button('Поле').click()
    await button('＋ Добавить').click()
    await add('Лён')
    await expect(studio.locator('.sf-who h4')).toHaveText('Лён')
    await studio.getByLabel(/Отладка/).check()
    await button('Автономия').click()
    await expect(studio.locator('.lf-blank')).toContainText('Отключите отладку')
    await button('Вручную').click()
    await studio.getByLabel(/Отладка/).uncheck()
    await button('Автономия').click()
    await studio.getByLabel('Название эксперимента').fill('Практика')
    await studio.getByLabel('Ходов', { exact: true }).fill('2')
    await studio.getByLabel('Пауза, сек').fill('2')
    await studio.getByLabel('Первая реплика').fill('Первый маршрут')
    await button('Запустить в фоне').click()
    const timeline = studio.locator('.lf-timeline')
    await expect(timeline).toContainText('Первый маршрут')
    await page.reload()
    await expect(page.locator('#model')).toHaveValue('ollama:fixture')
    await page.locator('#openStudio').click()
    await button('Поле').click()
    await button('Записи').click()
    await studio.locator('.lf-list button').filter({ hasText: 'Практика' }).click()
    await expect(timeline.locator('button')).toHaveCount(3, { timeout: 15000 })
    await expect(studio.locator('.lf-control')).toContainText('Завершён')
    expect(inputs).toHaveLength(0)
    await button('Воспроизвести запись').click()
    await expect(studio.getByLabel('Событие записи')).toHaveValue('0')
    await button('Приостановить просмотр').click()
    await button('Ветка с события 1').click()
    await studio.locator('.lf-roles select').selectOption('ollama:fixture')
    await studio.getByLabel('Ходов', { exact: true }).fill('1')
    await studio.getByLabel('Вызовов модели').fill('1')
    await button('Создать ветку эксперимента').click()
    await expect(button('Продолжить эксперимент')).toBeEnabled()
    await studio.getByLabel('Вмешаться в разговор').fill('Другой маршрут')
    await button('Передать реплику').click()
    await expect(timeline).toContainText('Другой маршрут')
    await button('Продолжить эксперимент').click()
    await expect(timeline).toContainText('Локальная версия.', { timeout: 10000 })
    await expect(timeline).toContainText('ollama:fixture')
    await expect(timeline.locator('.lf-mood')).toContainText(/Настроение [+-]?\d+ · Доверие \d+\/100/)
    await expect(studio.locator('.lab-route')).toContainText('Путь по графу')
    await studio.getByLabel('Сравнить с записью').selectOption({ index: 1 })
    await expect(studio.locator('.lf-reference')).toContainText('Правила · без модели')
    await page.setViewportSize({ width: 390, height: 844 })
    await expect
      .poll(() => studio.locator('.sf-shell aside').evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThan(3)
    await expect
      .poll(() => studio.locator('.sf-shell').evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThan(3)
    page.on('dialog', (dialog) => dialog.accept())
    const downloaded = page.waitForEvent('download')
    await button('Скачать запись').click()
    const json = readFileSync(await (await downloaded).path(), 'utf8')
    const record = JSON.parse(json)
    expect(record.format).toBe('kepos.experiment/1')
    expect(record.session.parent.seq).toBe(1)
    expect(record.events).toHaveLength(3)
    expect(record.events.at(-1).modelUsed).toEqual(true)
    expect(record.events.at(-1).mood).toEqual(expect.any(Number))
    expect(record.events.at(-1).trust).toEqual(expect.any(Number))
    expect(record.events.at(-1).target).toEqual('human')
    expect(record.events[0]).not.toHaveProperty('mood')
    expect(record.session.usedCalls).toBe(1)
    expect(json).not.toMatch(/"token"|"memories"|"secret"|"profile"|"bonds"|"mind"|"episodes"|"reflection"/)
    await button('Удалить запись').click()
    await expect(studio.locator('.lf-list button')).toHaveCount(1)
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toContain('Другой маршрут')
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('background external models require extra consent; a rule run can pause and stop', async ({ page }) => {
  const app = await start()
  try {
    const { studio, button, add } = await open(page, app.url)
    await button('Спутники').click()
    await add('Ива')
    await button('Модель').click()
    await studio.getByLabel('Источник ответов').selectOption('external')
    await studio.getByLabel('Идентификатор модели').fill('vendor/engine')
    const secret = 'fake-credential-stays-local'
    await studio.getByLabel('Токен OpenRouter').fill(secret)
    await studio.getByLabel(/Разрешаю передачу/).check()
    await button('Подключить модель').click()
    await button('На поле ↗').click()
    await button('Автономия').click()
    const mode = studio.locator('.lf-roles select')
    await expect(mode).toHaveValue('')
    await mode.selectOption('openrouter:vendor/engine')
    await expect(button('Запустить в фоне')).toBeDisabled()
    await studio.getByLabel(/Разрешаю передачу/).check()
    await expect(button('Запустить в фоне')).toBeEnabled()
    await studio.getByLabel('Вызовов модели').fill('4')
    await expect(button('Запустить в фоне')).toBeDisabled()
    await mode.selectOption('')
    await button('Запустить в фоне').click()
    await button('Пауза').click()
    await expect(button('Продолжить эксперимент')).toBeEnabled()
    await button('Продолжить эксперимент').click()
    await expect(button('Пауза')).toBeVisible()
    await button('Завершить').click()
    await expect(studio.locator('.lf-control')).toContainText('Остановлен')
    const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
    expect(saved).not.toContain(secret)
    await button('Вручную').click()
    await studio.getByLabel('Управление спутниками').selectOption('')
    await studio.getByRole('button', { name: /6 ходов/ }).click()
    await button('Вмешаться').click()
    await expect(studio.getByLabel('Сказать вслух')).toBeFocused()
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})

test('paused experiment accepts more than one page of human events without moving the agents', async ({
  page,
}) => {
  const app = await start()
  try {
    const { studio, button, add } = await open(page, app.url)
    await button('Поле').click()
    await button('＋ Добавить').click()
    await add('Астра')
    await button('Автономия').click()
    await studio.getByLabel('Пауза, сек').fill('60')
    await button('Запустить в фоне').click()
    const timeline = studio.locator('.lf-timeline')
    await expect(timeline.locator('button')).toHaveCount(2)
    await button('Пауза').click()
    await expect(button('Продолжить эксперимент')).toBeEnabled()
    for (let i = 1; i <= 32; i++) {
      const field = studio.getByLabel('Вмешаться в разговор')
      await field.fill('Запись №' + i)
      await field.press('Enter')
      await expect(field).toHaveValue('')
    }
    await button('Завершить').click()
    await expect(studio.locator('.lf-control')).toContainText('Остановлен')
    await page.reload()
    await page.locator('#openStudio').click()
    await button('Поле').click()
    await button('Записи').click()
    await studio.locator('.lf-list button').click()
    await expect(timeline.locator('button')).toHaveCount(34)
    await expect(timeline.locator('[aria-current=true]')).toContainText('Запись №32')
    await button('Предыдущее событие').click()
    await expect(timeline.locator('[aria-current=true]')).toContainText('Запись №31')
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})
