import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync, realpathSync, readFileSync, rmSync } from 'node:fs'
import { browser } from '../../../../kepos-core/tests/fixtures/browser.mjs'
import { start } from './server.mjs'

async function open(page: Page, url: string) {
  await page.goto(url)
  await expect(page.locator('#model')).toHaveValue('ollama:fixture')
  await page.locator('#openStudio').click()
  const studio = page.locator('#agentStudio')
  await studio.getByRole('button', { name: 'Поле', exact: true }).click()
  const field = studio.locator('.sf-shell')
  const button = (name: string) => field.getByRole('button', { name, exact: true })
  const add = async (name: string) => {
    await button('＋ Добавить').click()
    await field.getByLabel('Имя спутника').fill(name)
    await button('Создать спутника').click()
    await expect(field.locator('h4')).toHaveText(name)
  }
  await expect(field.locator('h4')).toHaveText('Вы')
  return { field, button, add }
}

test('world roundtrip, optional sandbox, profile tuning and six-step controls', async ({ page }) => {
  const app = await start()
  try {
    const { field, button, add } = await open(page, app.url)
    const hasSpace = (await page.locator('html').getAttribute('data-field')) === 'true'
    if (hasSpace) {
      await expect(field.locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts')
      const child = field.frameLocator('iframe')
      await expect(child.getByRole('button', { name: 'Вы' })).toBeVisible()
      await expect(field.locator('.sf-stage')).toHaveAttribute('data-mode', /^(vrm|plan)$/)
      const headers = (await page.request.get(new URL('/field/index.html', app.url).href)).headers()
      expect(headers['content-security-policy']).toContain('sandbox allow-scripts')
      expect(headers['content-security-policy']).toContain('connect-src blob: data:')
    } else await expect(field.locator('.sf-plan')).toBeVisible()
    await add('Лён')
    await button('Характер').click()
    await field.getByLabel('Цель').fill('Отправиться в Антарктиду')
    await button('Применить').click()
    await expect(field.locator('.sf-who')).toContainText('Антарктиду')
    await button('Облик и карта').click()
    await field.getByLabel('Публичное описание').fill('Ботаник')
    await button('Применить').click()
    await add('Ива')
    await expect(field.locator('.sf-sight')).toContainText('Ботаник')
    await expect(field.locator('.sf-sight')).not.toContainText('Антарктиду')
    if (hasSpace) {
      const child = field.frameLocator('iframe')
      await child.getByRole('button', { name: 'Лён' }).click()
      await expect(field.locator('h4')).toHaveText('Лён')
      await field.locator('.sf-cast').getByRole('button', { name: 'Ива' }).click()
    }
    await button('Помахать').click()
    await button('Кивнуть').click()
    await field.getByLabel(/Отладка/).check()
    await expect(field.locator('.sf-sight')).toContainText('Антарктиду')
    await button('Сделать ход').click()
    await expect(field.getByRole('log').locator('p')).toHaveCount(1)
    await field.getByLabel(/Отладка/).uncheck()
    await expect(field.getByRole('log')).toHaveCount(0)
    await field.getByRole('button', { name: /6 ходов/ }).click()
    await expect(field.getByRole('log').locator('p')).toHaveCount(2)
    await button('Стоп').click()
    const download = page.waitForEvent('download')
    await button('Скачать карту').click()
    const map = readFileSync(await (await download).path(), 'utf8')
    expect(JSON.parse(map).actors).toHaveLength(3)
    expect(map).toContain('Ботаник')
    expect(map).not.toMatch(/Антарктиду|memory|traits|revision|reply|goal|history/)
    await button('Убрать с поля').click()
    await expect(field.locator('.sf-cast button')).toHaveCount(2)
    const upload = (buffer: string) =>
      field
        .locator('input[type=file]')
        .setInputFiles({ name: 'world.json', mimeType: 'application/json', buffer: Buffer.from(buffer) })
    await upload(JSON.stringify({ ...JSON.parse(map), secret: 'invalid' }))
    await expect(field.getByRole('alert')).toBeVisible()
    await expect(field.locator('.sf-cast button')).toHaveCount(2)
    await upload(map)
    await expect(field.locator('.sf-cast button')).toHaveCount(3)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(() => field.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
    await expect
      .poll(() => field.locator('aside').evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThan(3)
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})

test('only visible speech reaches the selected local model, debug is ephemeral', async ({ page }) => {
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
          dx: 0.2,
          dz: 0.2,
          reply: 'Каким был твой путь?',
        }),
      )
    },
  )
  app.resident()
  try {
    const { field, button, add } = await open(page, app.url)
    await add('Марс')
    await field.getByLabel('Управление спутниками').selectOption('ollama:fixture')
    await field.getByLabel('Отладка', { exact: false }).check()
    await field.getByLabel('Сказать вслух').fill('Внутренняя реплика')
    await button('Сказать').click()
    const turn = async () => {
      const res = page.waitForResponse(
        (r) => r.url().endsWith('/studio') && r.request().postDataJSON().command?.request?.step != null,
      )
      await button('Сделать ход').click()
      return (await res).json()
    }
    const first = await turn()
    expect(first.scene.event.gesture).toBe('wave')
    expect(first.companion.history).toHaveLength(0)
    expect(inputs[0]).toContain('Внутренняя реплика')
    await field.getByLabel(/Отладка/).uncheck()
    await field.getByLabel('Сказать вслух').fill('Привет из поезда')
    await button('Сказать').click()
    const second = await turn()
    expect(inputs[1]).toContain('Привет из поезда')
    expect(inputs[1]).not.toContain('Внутренняя реплика')
    expect(second.companion.revision).toBe(first.companion.revision + 1)
    expect(second.companion.history).toHaveLength(0)
    expect(second.companion.memories).toHaveLength(0)
    expect(JSON.stringify(second.companion)).not.toContain('Каким был твой путь?')
    expect(second.scene.world.actors[1].x).toBeCloseTo(first.scene.world.actors[1].x + 0.2)
    await expect(field.getByRole('log')).toContainText('Каким был твой путь?')
    await field.locator('.lf-mind > summary').click()
    await expect(field.locator('.lab-bond .cp-source')).toContainText('ollama:fixture')
    await field.getByLabel('Управление спутниками').selectOption('')
    await turn()
    await expect(field.locator('.lab-bond .cp-source')).toHaveText('Правила · без модели')
    await page.reload()
    await page.locator('#openStudio').click()
    const studio = page.locator('#agentStudio')
    await studio.getByRole('button', { name: 'Спутники' }).click()
    await studio.getByRole('button', { name: 'Опыт', exact: true }).click()
    await studio.locator('.lab-experience summary').click()
    await expect(studio.locator('.lab-episode .cp-source')).toHaveText([
      'Правила · без модели',
      /ollama:fixture/,
    ])
    await expect(studio.locator('.lab-bond .cp-source')).toHaveText('Правила · без модели')
    expect(inputs).toHaveLength(2)
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('bring an existing companion from the catalog to the offline plan without duplicating it', async ({
  page,
}) => {
  const app = await start()
  try {
    await page.goto(app.url)
    await page.evaluate(() => {
      delete document.documentElement.dataset.field
    })
    await page.locator('#openStudio').click()
    const studio = page.locator('#agentStudio')
    const catalog = studio.getByRole('button', { name: 'Спутники', exact: true })
    await catalog.click()
    await studio.getByLabel('Имя спутника').fill('Луна')
    await studio.getByRole('button', { name: 'Создать спутника' }).click()
    const enter = studio.getByRole('button', { name: 'На поле ↗' })
    await enter.click()
    const plan = studio.locator('.sf-plan')
    await expect(plan.getByRole('button', { name: 'Луна' })).toBeVisible()
    await expect(studio.locator('.sf-who h4')).toHaveText('Луна')
    const position = await studio.locator('.sf-who code').innerText()
    await plan.dblclick({ position: { x: 120, y: 200 } })
    await expect(studio.locator('.sf-who code')).not.toHaveText(position)
    await catalog.click()
    await enter.click()
    await expect(plan.getByRole('button')).toHaveCount(2)
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})
